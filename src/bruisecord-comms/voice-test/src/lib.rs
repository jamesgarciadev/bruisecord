//! A two-person voice delay test. One person gets a key, the other enters it, and both see the
//! delay. See "Voice delay test" in the comms README.

#[cfg(target_os = "android")]
mod android;
pub mod client;
pub mod codec;
#[cfg(windows)]
pub mod devices;
pub mod jitter;
pub mod measure;
pub mod peer;
pub mod site;

/// Opus's RTP clock, and the only sample rate used here.
pub const RATE: usize = 48_000;
/// 5 ms. Browsers can't go below 10.
pub const FRAME: usize = 240;

/// Asks the system to run this thread ahead of ordinary work, as audio software does.
pub fn prioritize_thread() {
    #[cfg(windows)]
    {
        use windows::Win32::System::Threading::AvSetMmThreadCharacteristicsW;
        let mut task = 0;
        // Only helps on a busy machine, so failing is fine.
        let _ = unsafe { AvSetMmThreadCharacteristicsW(windows::core::w!("Pro Audio"), &mut task) };
    }
    #[cfg(target_os = "android")]
    // SAFETY: changes only this thread's priority. Android allows apps to do this for audio.
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, libc::gettid() as libc::id_t, -19);
    }
}
