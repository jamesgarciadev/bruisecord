using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Infrastructure;

/// <summary>Durable data context (PostgreSQL). VoiceState is ephemeral — Redis, not here (bible §5.8, ADR-006).</summary>
public class BrucecordDbContext(DbContextOptions<BrucecordDbContext> options)
    : DbContext(options)
{
    public DbSet<User> Users => Set<User>();
    public DbSet<Guild> Guilds => Set<Guild>();
    public DbSet<GuildMember> GuildMembers => Set<GuildMember>();
    public DbSet<Channel> Channels => Set<Channel>();
    public DbSet<Invite> Invites => Set<Invite>();
    public DbSet<Conversation> Conversations => Set<Conversation>();
    public DbSet<ConversationMember> ConversationMembers => Set<ConversationMember>();
    public DbSet<Message> Messages => Set<Message>();
    public DbSet<SoundboardSound> SoundboardSounds => Set<SoundboardSound>();
    public DbSet<RefreshToken> RefreshTokens => Set<RefreshToken>();
    public DbSet<Device> Devices => Set<Device>();
    public DbSet<SavedAddress> SavedAddresses => Set<SavedAddress>();
    public DbSet<AuditLogEntry> AuditLogEntries => Set<AuditLogEntry>();
    public DbSet<MemberRestriction> MemberRestrictions => Set<MemberRestriction>();
    public DbSet<ChannelRestriction> ChannelRestrictions => Set<ChannelRestriction>();

    public override int SaveChanges(bool acceptAllChangesOnSuccess)
    {
        StampEntities();
        return base.SaveChanges(acceptAllChangesOnSuccess);
    }

    public override Task<int> SaveChangesAsync(bool acceptAllChangesOnSuccess, CancellationToken cancellationToken = default)
    {
        StampEntities();
        return base.SaveChangesAsync(acceptAllChangesOnSuccess, cancellationToken);
    }

    private void StampEntities()
    {
        var now = DateTime.UtcNow;
        foreach (var channel in ChangeTracker.Entries<Channel>().Where(c => c.State == EntityState.Added && c.Entity.Type == ChannelType.Text).ToList())
        {
            if (channel.Entity.Id == Guid.Empty) channel.Entity.Id = Uuid7.NewGuid();
            Conversations.Add(new Conversation { Id = channel.Entity.Id, Kind = ConversationKind.Channel, ChannelId = channel.Entity.Id });
        }
        foreach (var entry in ChangeTracker.Entries<IEntity>())
        {
            switch (entry.State)
            {
                case EntityState.Added:
                    if (entry.Entity.Id == Guid.Empty) entry.Entity.Id = Uuid7.NewGuid();
                    entry.Entity.CreatedAt = now;
                    entry.Entity.UpdatedAt = now;
                    break;
                case EntityState.Modified:
                    entry.Entity.UpdatedAt = now;
                    break;
            }
        }
    }

    protected override void OnModelCreating(ModelBuilder mb)
    {
        mb.Entity<User>(e =>
        {
            e.HasIndex(u => u.Username).IsUnique();
            e.HasIndex(u => u.Email).IsUnique();
            e.Property(u => u.Username).HasMaxLength(32);
            e.Property(u => u.Email).HasMaxLength(254);
            e.HasIndex(u => u.InstanceRole).IsUnique().HasFilter($"\"InstanceRole\" = {(int)InstanceRole.Owner}"); // one Owner
        });

        mb.Entity<Guild>(e =>
        {
            e.Property(g => g.Name).HasMaxLength(100);
            e.HasOne(g => g.Owner).WithMany().HasForeignKey(g => g.OwnerId)
             .OnDelete(DeleteBehavior.Restrict);
        });

        mb.Entity<GuildMember>(e =>
        {
            e.HasKey(gm => new { gm.GuildId, gm.UserId });   // composite PK (§5.3)
            e.HasOne(gm => gm.Guild).WithMany(g => g.Members).HasForeignKey(gm => gm.GuildId)
             .OnDelete(DeleteBehavior.Cascade);
            e.HasOne(gm => gm.User).WithMany(u => u.GuildMemberships).HasForeignKey(gm => gm.UserId)
             .OnDelete(DeleteBehavior.Cascade);
        });

        mb.Entity<Channel>(e =>
        {
            e.Property(c => c.Name).HasMaxLength(100);
            e.HasOne(c => c.Guild).WithMany(g => g.Channels).HasForeignKey(c => c.GuildId)
             .OnDelete(DeleteBehavior.Cascade);
            e.HasOne(c => c.Parent).WithMany(c => c.Children).HasForeignKey(c => c.ParentId)
             .OnDelete(DeleteBehavior.SetNull);
            e.HasIndex(c => new { c.GuildId, c.ParentId, c.Position });
        });

        mb.Entity<Invite>(e =>
        {
            e.HasIndex(i => i.Code).IsUnique();
            e.Property(i => i.Code).HasMaxLength(8);
            e.HasOne(i => i.Guild).WithMany(g => g.Invites).HasForeignKey(i => i.GuildId)
             .OnDelete(DeleteBehavior.Cascade);
        });

        mb.Entity<Message>(e =>
        {
            e.Property(m => m.Content).HasMaxLength(2000);
            e.HasOne(m => m.Conversation).WithMany().HasForeignKey(m => m.ConversationId)
             .OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(m => new { m.ConversationId, m.Seq }).IsUnique();
            e.HasIndex(m => new { m.ConversationId, m.AuthorId, m.Nonce }).IsUnique();
            e.HasIndex(m => new { m.ConversationId, m.Rev });
            e.HasOne(m => m.Target).WithMany().HasForeignKey(m => m.TargetId).OnDelete(DeleteBehavior.SetNull);
        });

        mb.Entity<Conversation>(e =>
        {
            e.HasOne(c => c.Channel).WithOne(c => c.Conversation).HasForeignKey<Conversation>(c => c.ChannelId)
             .OnDelete(DeleteBehavior.Cascade);
            e.Property(c => c.PairKey).HasMaxLength(73);
            e.HasIndex(c => c.PairKey).IsUnique();
            e.Property(c => c.Name).HasMaxLength(100);
        });

        mb.Entity<ConversationMember>(e =>
        {
            e.HasKey(m => new { m.ConversationId, m.UserId });
            e.HasOne<Conversation>().WithMany(c => c.People).HasForeignKey(m => m.ConversationId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne(m => m.User).WithMany().HasForeignKey(m => m.UserId).OnDelete(DeleteBehavior.Cascade);
        });

        mb.Entity<SoundboardSound>(e =>
        {
            e.Property(s => s.Name).HasMaxLength(32);
            e.Property(s => s.Volume).HasPrecision(3, 2);
            e.HasOne(s => s.Guild).WithMany(g => g.SoundboardSounds).HasForeignKey(s => s.GuildId)
             .OnDelete(DeleteBehavior.Cascade);
        });

        mb.Entity<AuditLogEntry>(e =>
        {
            e.Property(a => a.Action).HasMaxLength(64);
            e.Property(a => a.Reason).HasMaxLength(512);
            e.Property(a => a.Changes).HasColumnType("jsonb");
            e.HasIndex(a => new { a.GuildId, a.CreatedAt, a.Id }).IsDescending(false, true, true);
            e.HasOne(a => a.Guild).WithMany().HasForeignKey(a => a.GuildId)
             .OnDelete(DeleteBehavior.Cascade);
        });

        mb.Entity<MemberRestriction>(e =>
        {
            e.HasKey(r => new { r.GuildId, r.UserId });
            e.HasOne(r => r.Guild).WithMany().HasForeignKey(r => r.GuildId)
             .OnDelete(DeleteBehavior.Cascade);
            e.HasOne(r => r.User).WithMany().HasForeignKey(r => r.UserId)
             .OnDelete(DeleteBehavior.Cascade);
        });

        mb.Entity<ChannelRestriction>(e =>
        {
            e.HasKey(r => new { r.ChannelId, r.UserId });
            e.HasOne(r => r.Channel).WithMany().HasForeignKey(r => r.ChannelId)
             .OnDelete(DeleteBehavior.Cascade);
            e.HasOne(r => r.User).WithMany().HasForeignKey(r => r.UserId)
             .OnDelete(DeleteBehavior.Cascade);
        });

        mb.Entity<Device>(e =>
        {
            e.HasIndex(d => d.TokenHash).IsUnique();
            e.Property(d => d.TokenHash).HasMaxLength(128);
            e.Property(d => d.Name).HasMaxLength(40);
            e.Property(d => d.Type).HasMaxLength(16);
            e.HasOne(d => d.PairedBy).WithMany().HasForeignKey(d => d.PairedById)
             .OnDelete(DeleteBehavior.SetNull);
        });

        mb.Entity<SavedAddress>(e =>
        {
            e.Property(a => a.Address).HasMaxLength(64);
            e.HasIndex(a => a.At);
            e.HasOne(a => a.User).WithMany().HasForeignKey(a => a.UserId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne(a => a.Device).WithMany().HasForeignKey(a => a.DeviceId).OnDelete(DeleteBehavior.Cascade);
        });

        mb.Entity<RefreshToken>(e =>
        {
            e.HasOne(t => t.Device).WithMany().HasForeignKey(t => t.DeviceId)
             .OnDelete(DeleteBehavior.Cascade);
            e.Property(t => t.TokenHash).HasMaxLength(128);
            e.HasIndex(t => t.TokenHash).IsUnique();
            e.HasIndex(t => t.FamilyId);
            e.HasOne(t => t.User).WithMany().HasForeignKey(t => t.UserId)
             .OnDelete(DeleteBehavior.Cascade);
        });
    }
}
