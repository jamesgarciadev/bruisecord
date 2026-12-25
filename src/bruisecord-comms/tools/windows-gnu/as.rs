//! A minimal `as` for Windows machines without MinGW, used only by `cargo.ps1` next to it.
//!
//! Rust's windows-gnu toolchain ships `dlltool`, which many crates need, but not the assembler that
//! `dlltool` calls. This stands in for it, using the LLVM assembler built into rustc.
use std::{env, fs, path::PathBuf, process::{Command, exit}};

fn main() {
    let (mut out, mut input) = (PathBuf::from("a.out"), None);
    let mut args = env::args_os().skip(1);
    while let Some(arg) = args.next() {
        if arg == "-o" {
            out = args.next().expect("-o needs a path").into();
        } else if !arg.to_string_lossy().starts_with('-') {
            input = Some(PathBuf::from(arg));
        }
    }
    let input = fs::canonicalize(input.expect("no input file")).expect("input not found");
    // One wrapper crate per output file, so parallel invocations never collide.
    let wrapper = out.with_extension("shim.rs");
    let source = format!(
        "#![no_std]\ncore::arch::global_asm!(include_str!({:?}), options(att_syntax, raw));\n",
        input.display().to_string()
    );
    fs::write(&wrapper, source).expect("write wrapper");
    let status = Command::new(env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
        .args(["--crate-type=lib", "--crate-name=shim", "--emit=obj", "-Cpanic=abort", "-Ccodegen-units=1", "-o"])
        .arg(&out)
        .arg(&wrapper)
        .status()
        .expect("run rustc");
    let _ = fs::remove_file(&wrapper);
    exit(status.code().unwrap_or(1));
}
