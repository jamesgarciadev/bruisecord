"""Reference model for docs/messages-design.md, one conversation. Standard library only.

  python docs/models/messages_model.py [histories] [first seed]   random histories, then every rule broken on purpose
"""
import random
import sys

PAGE, CHANGES = 3, 4  # tiny on purpose, so that every history crosses the limits


class Server:
    def __init__(self, broken):
        self.broken, self.rev, self.seq, self.reset_rev = broken, 0, 0, 0
        self.rows, self.open, self.read = {}, [], {}

    def begin_send(self, author, nonce, text):
        """With the lock, taking numbers and committing are one step. Without it, another send can come in between."""
        if 'no_nonce' not in self.broken:
            for r in self.rows.values():
                if r['nonce'] == (author, nonce):
                    return dict(r)
        self.rev += 1
        self.seq += 1
        row = dict(seq=self.seq, rev=self.rev, author=author, nonce=(author, nonce), text=text, deleted=False)
        if 'no_lock' in self.broken:
            self.open.append(row)
            return None
        self.rows[row['seq']] = row
        return dict(row)

    def commit_one(self, rng):
        if self.open:
            row = self.open.pop(rng.randrange(len(self.open)))
            self.rows[row['seq']] = row
            return dict(row)

    def change(self, seq, text):
        row = self.rows.get(seq)
        if not row or row['deleted']:
            return None
        self.rev += 1
        row.update(rev=self.rev, text=text or '', deleted=text is None)
        return dict(row)

    def purge(self, author):
        """The account was deleted: its rows go, and everyone has to load again."""
        gone = [s for s, r in self.rows.items() if r['author'] == author]
        for s in gone:
            del self.rows[s]
        if gone:
            self.rev += 1
            if 'no_reset_on_purge' not in self.broken:
                self.reset_rev = self.rev

    def visible(self, after):
        """Someone added to a group sees only what was sent after that."""
        return [r for s, r in self.rows.items() if s > after or 'history_leaks' in self.broken]

    def page(self, after, before=None):
        seqs = sorted((r['seq'] for r in self.visible(after) if before is None or r['seq'] < before), reverse=True)
        return dict(rev=self.rev, rows=[dict(self.rows[s]) for s in seqs[:PAGE]], more=len(seqs) > PAGE)

    def changes(self, since, after):
        rows = sorted((dict(r) for r in self.visible(after) if r['rev'] > since), key=lambda r: r['rev'])
        if since < self.reset_rev or len(rows) > CHANGES:
            return dict(reset=True)
        return dict(reset=False, rev=self.rev, rows=rows)

    def mark_read(self, user, seq):
        self.read[user] = seq if 'read_goes_back' in self.broken else max(seq, self.read.get(user, 0))


class Client:
    def __init__(self, name, server, broken):
        self.name, self.server, self.broken = name, server, broken
        self.connected, self.inbox, self.late_page = False, [], None
        self.member, self.after = True, 0
        self.rev, self.low, self.rows, self.unsent, self.nonce = 0, None, {}, [], 0

    def reload(self):
        p = self.server.page(self.after)
        self.rows = {r['seq']: r for r in p['rows']}
        self.rev, self.late_page = p['rev'], None
        self.low = min(self.rows) if p['more'] else 0

    def put(self, row):
        """A row outside the loaded part is ignored; it is read fresh when that part is loaded."""
        if row['seq'] >= self.low:
            self.rows[row['seq']] = row

    def catch_up(self, since):
        c = self.server.changes(since, self.after)
        if c['reset']:
            return self.reload()
        for r in c['rows']:
            self.put(r)
        self.rev = max(self.rev, c['rev'])

    def connect(self):
        self.connected, self.inbox = True, []
        if self.low is None:
            self.reload()
        elif 'no_catch_up' not in self.broken:
            self.catch_up(self.rev)

    def event(self, row):
        # Everything up to self.rev is already here. A late notice could bring back a row that a reload removed.
        if 'old_notice' not in self.broken and row['rev'] <= self.rev:
            return
        if 'no_gap_check' not in self.broken and row['rev'] > self.rev + 1:
            return self.catch_up(self.rev)
        self.put(row)
        self.rev = max(self.rev, row['rev'])

    def ask_older(self):
        if self.connected and self.low and not self.late_page:
            self.late_page = (self.low, self.server.page(self.after, self.low))

    def get_older(self):
        if not self.late_page:
            return
        (low, p), self.late_page = self.late_page, None
        if low != self.low:
            return
        for r in p['rows']:
            self.rows.setdefault(r['seq'], r)
        self.low = min((r['seq'] for r in p['rows']), default=0) if p['more'] else 0
        # Changes to these rows were ignored while the answer was on its way.
        if p['rev'] < self.rev and 'late_page' not in self.broken:
            self.catch_up(p['rev'])


def run(seed, broken=()):
    rng, server = random.Random(seed), Server(broken)
    clients = [Client(n, server, broken) for n in 'abc']
    intended, purged, best_read = set(), set(), {}
    clients[2].member = rng.random() < .5  # otherwise added later

    def tell(row):
        for c in clients:
            if row and c.connected and (row['seq'] > c.after or 'notice_leaks' in broken) and rng.random() > .15:          # some events are lost
                c.inbox += [row] * (2 if rng.random() < .1 else 1)  # and some come twice

    def send(c):
        nonce, text = c.unsent[0]
        tell(server.begin_send(c.name, nonce, text))
        if rng.random() > .3:  # otherwise the answer is lost and it is sent again
            c.unsent.pop(0)

    for _ in range(rng.randint(20, 90)):
        c, what = rng.choice(clients), rng.random()
        if not c.member:
            if what < .1:
                c.member, c.after = True, server.seq
            continue
        if what < .22 and c.name not in purged:
            c.nonce += 1
            c.unsent.append((c.nonce, f'{c.name}{c.nonce}'))
            intended.add((c.name, c.nonce))
        elif what < .40 and c.connected and c.unsent:
            send(c)
        elif what < .52 and server.rows:
            tell(server.change(rng.choice(list(server.rows)), None if rng.random() < .3 else f'e{rng.random()}'))
        elif what < .60:
            c.connected, c.inbox = False, []
        elif what < .70 and not c.connected:
            c.connect()
        elif what < .86 and c.inbox:
            c.event(c.inbox.pop(rng.randrange(len(c.inbox))))       # in any order
        elif what < .91:
            c.ask_older()
        elif what < .95:
            c.get_older()
        elif what < .98 and c.rows:
            seq = rng.choice(list(c.rows))                          # an older window can report late
            best_read[c.name] = max(seq, best_read.get(c.name, 0))
            server.mark_read(c.name, seq)
        elif what > .995 and not purged and c.name == 'a':
            purged.add('a')
            c.unsent.clear()
            server.purge('a')
        if rng.random() < .5:
            tell(server.commit_one(rng))
        assert all(s > c.after for s in c.rows), 'someone sees messages from before they were added'

    # Settle: everything unsent is sent, connections come back, then everyone scrolls to the top.
    for c in clients:
        if not c.member:
            c.member, c.after = True, server.seq
        if not c.connected:
            c.connect()
        while c.unsent:
            send(c)
    while server.open:
        tell(server.commit_one(rng))
    for c in clients:
        while c.inbox:
            c.event(c.inbox.pop(0))
        c.get_older()
        c.connected = False
        c.connect()
        while c.low:
            c.ask_older()
            c.get_older()

    for c in clients:
        assert all(s > c.after for s in c.rows), 'someone sees messages from before they were added'
    truth = {s: (r['text'], r['deleted']) for s, r in server.rows.items()}
    for c in clients:
        assert {s: (r['text'], r['deleted']) for s, r in c.rows.items()} == {s: t for s, t in truth.items() if s > c.after}, 'a client shows something else'
    stored = [r['nonce'] for r in server.rows.values()]
    assert len(stored) == len(set(stored)), 'a message is there twice'
    assert {n for n in intended if n[0] not in purged} <= set(stored), 'a message is lost'
    assert not any(r['deleted'] and r['text'] for r in server.rows.values()), 'deleted text is still there'
    assert all(server.read[u] == s for u, s in best_read.items()), 'a read message is unread again'


RULES = ['no_lock', 'no_nonce', 'no_reset_on_purge', 'read_goes_back', 'no_catch_up', 'no_gap_check', 'late_page', 'old_notice',
         'history_leaks', 'notice_leaks']


def failures(seeds, broken=()):
    found = {}
    for s in seeds:
        try:
            run(s, broken)
        except AssertionError as e:
            found.setdefault(str(e), []).append(s)
    return found


if __name__ == '__main__':
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 5000
    first = int(sys.argv[2]) if len(sys.argv) > 2 else 0
    bad = failures(range(first, first + n))
    print(f'{n} histories:', {k: (len(v), v[:3]) for k, v in bad.items()} or 'all correct')
    for rule in RULES:
        got = failures(range(first, first + min(n, 5000)), (rule,))
        print(f'  broken {rule:18}', {k: len(v) for k, v in got.items()} or 'NOT CAUGHT')
    sys.exit(bool(bad))
