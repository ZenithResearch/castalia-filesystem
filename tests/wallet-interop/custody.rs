// Run only via the harness. FD 3 is a private pipe to its parent.
// Synthetic owner lives for one test run. No recovery or export.
use castalia_wallet_core::create_wallet;
use std::io::{BufRead, Write};
use std::os::fd::FromRawFd;
fn main() -> std::io::Result<()> {
    let mut pipe = unsafe { std::fs::File::from_raw_fd(3) };
    let (wallet, _) =
        create_wallet("TemporarySyntheticFixtureOnly-9845!", 1).expect("synthetic owner");
    writeln!(pipe, "{}", wallet.public_key_hex())?;
    for line in std::io::stdin().lock().lines() {
        let s = line?;
        let result = match s.split('\t').collect::<Vec<_>>().as_slice() {
            ["wrap", binding, raw] if raw.len() == 64 => {
                let mut key = [0u8; 32];
                for (i, byte) in key.iter_mut().enumerate() {
                    *byte = u8::from_str_radix(&raw[2 * i..2 * i + 2], 16).expect("hex");
                }
                let result = wallet.wrap_files_key(binding, &key);
                key.fill(0);
                result
            }
            ["unwrap", binding, envelope] => wallet
                .unwrap_files_key(binding, envelope)
                .map(|k| k.iter().map(|v| format!("{v:02x}")).collect()),
            _ => break,
        };
        writeln!(pipe, "{}", result.unwrap_or_else(|_| "FAIL".into()))?;
    }
    Ok(())
}
