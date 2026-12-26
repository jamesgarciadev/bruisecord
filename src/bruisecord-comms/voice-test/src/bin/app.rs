//! The downloadable Windows app. Asks for a key, measures the delay, then lets the two people talk.

use std::io::Write;

use bruisecord_voice_test::client::{self, Step};
use bruisecord_voice_test::peer::Peer;
use bruisecord_voice_test::site::server_from_file_name;

/// For running without questions: `--server HOST:PORT`, and `--create` or `--join KEY`.
#[derive(Default)]
struct Options {
    server: Option<String>,
    create: bool,
    join: Option<String>,
}

fn main() {
    let mut options = Options::default();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--server" => options.server = args.next(),
            "--create" => options.create = true,
            "--join" => options.join = args.next(),
            _ => return println!("Options: --server HOST:PORT, --create, --join KEY"),
        }
    }
    let unattended = options.create || options.join.is_some();
    println!("Bruisecord voice delay test\n");
    let result = run(options, unattended);
    if let Err(message) = &result {
        println!("\n{message}");
    }
    if unattended {
        std::process::exit(i32::from(result.is_err()));
    }
    // Opened by double-click, the window closes with the program.
    ask("\nPress Enter to close.");
}

fn run(options: Options, unattended: bool) -> Result<(), String> {
    let own_name = std::env::current_exe()
        .ok()
        .and_then(|path| path.file_name()?.to_str().map(str::to_owned));
    let server = options
        .server
        .or_else(|| server_from_file_name(&own_name?))
        .unwrap_or_else(|| ask("Address of the test page, like 192.168.1.20:8790: "));
    let key = if options.create {
        String::new()
    } else {
        options.join.unwrap_or_else(|| {
            ask("Type the other person's 6-character key, or just press Enter to get a key: ")
        })
    };
    let device = if cfg!(windows) {
        "Windows app"
    } else {
        "Test app"
    };
    let done = client::run(&server, &key, device, |step| match step {
        Step::Connecting => println!("Connecting."),
        Step::Waiting(key) => {
            println!("\nYour key:  {key}\n\nGive it to the other person. Waiting for them...");
        }
        Step::Measuring => println!("Measuring. This takes about 15 seconds."),
    })?;
    println!("\nVoice delay, one way:  {:.0} ms", done.delay.median);
    println!(
        "Between {}. Half of the tests were {:.0}-{:.0} ms.",
        done.devices.join(" and "),
        done.delay.low,
        done.delay.high
    );
    if unattended {
        return Ok(());
    }
    talk(done.peer)
}

#[cfg(windows)]
fn talk(peer: Peer) -> Result<(), String> {
    println!("\nMicrophones and speakers add more. To hear it for yourselves, put on headphones.");
    if !ask("Type T and press Enter to turn on your microphone and talk, or just Enter to finish: ")
        .eq_ignore_ascii_case("t")
    {
        return Ok(());
    }
    let (talking, microphone, speakers) = bruisecord_voice_test::devices::talk(peer)?;
    println!(
        "\nYour microphone is on. Windows hands over sound every {:.1} ms from the microphone and {:.1} ms to the speakers.",
        microphone, speakers
    );
    ask("Press Enter to stop. ");
    drop(talking);
    Ok(())
}

#[cfg(not(windows))]
fn talk(_: Peer) -> Result<(), String> {
    Ok(())
}

fn ask(question: &str) -> String {
    print!("{question}");
    let _ = std::io::stdout().flush();
    let mut answer = String::new();
    let _ = std::io::stdin().read_line(&mut answer);
    answer.trim().to_owned()
}
