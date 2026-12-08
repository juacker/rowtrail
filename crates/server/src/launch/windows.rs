//! Whether a Windows directory is private: only this user, SYSTEM, administrators and
//! TrustedInstaller can open it, and nobody else can replace it or a directory above it. A
//! directory created inside inherits its ACL from the start, so other users never get a
//! moment in which they could open it.
//!
//! The security descriptors come from inbox tools as SDDL, which does not depend on the
//! language of the system.

/// Who may hold rights on the path: SYSTEM, administrators, TrustedInstaller, the creator of
/// a child (inherit-only placeholder) and the owner (owners are checked to be trusted too).
const TRUSTED: [&str; 7] = [
    "SY",
    "S-1-5-18",
    "BA",
    "S-1-5-32-544",
    "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
    "CO",
    "OW",
];

/// Rights that let a principal replace an object, change its ACL or take it over:
/// GENERIC_ALL, WRITE_OWNER, WRITE_DAC, DELETE and FILE_DELETE_CHILD.
const TAKEOVER: u32 = 0x1000_0000 | 0x8_0000 | 0x4_0000 | 0x1_0000 | 0x40;

struct Ace {
    allow: bool,
    /// Applies only to children created later, not to the object itself.
    inherit_only: bool,
    /// `None` for rights this parser does not know, which count as every right.
    rights: Option<u32>,
    sid: String,
}

/// The owner and DACL of one SDDL string; a `None` DACL grants everyone everything.
fn parse(sddl: &str) -> Result<(String, Option<Vec<Ace>>), String> {
    let owner = sddl.strip_prefix("O:").ok_or("no owner")?;
    let owner = match owner.strip_prefix("S-") {
        Some(sid) => {
            &owner[..2 + sid
                .find(|c: char| !(c.is_ascii_digit() || c == '-'))
                .unwrap_or(sid.len())]
        }
        // A two-letter alias such as SY.
        None => owner.get(..2).ok_or("no owner")?,
    };
    let dacl = &sddl[sddl.find("D:").ok_or("no DACL")? + 2..];
    // Get-Acl prints no SACL by default; ignore one if present.
    let dacl = &dacl[..dacl.find("S:").unwrap_or(dacl.len())];
    let flags = &dacl[..dacl.find('(').unwrap_or(dacl.len())];
    if flags.contains("NO_ACCESS_CONTROL") {
        return Ok((owner.to_owned(), None));
    }
    let mut aces = Vec::new();
    let mut rest = &dacl[flags.len()..];
    while let Some(body) = rest.strip_prefix('(') {
        let end = body.find(')').ok_or("unterminated ACE")?;
        let fields: Vec<_> = body[..end].split(';').collect();
        let [kind, flags, rights, _, _, sid, ..] = fields[..] else {
            return Err(format!("malformed ACE ({})", &body[..end]));
        };
        aces.push(Ace {
            allow: !kind.ends_with('D'),
            inherit_only: pairs(flags).any(|f| f == "IO"),
            rights: parse_rights(rights),
            sid: sid.to_owned(),
        });
        // Conditional ACEs nest parentheses; what is left of one fails to parse.
        rest = &body[end + 1..];
        rest = &rest[rest.find('(').unwrap_or(rest.len())..];
    }
    Ok((owner.to_owned(), Some(aces)))
}

fn pairs(codes: &str) -> impl Iterator<Item = &str> {
    (0..codes.len() / 2).filter_map(move |i| codes.get(2 * i..2 * i + 2))
}

fn parse_rights(rights: &str) -> Option<u32> {
    if let Some(hex) = rights.strip_prefix("0x") {
        return u32::from_str_radix(hex, 16).ok();
    }
    if !rights.len().is_multiple_of(2) {
        return None;
    }
    pairs(rights).try_fold(0, |mask, code| {
        let bits = match code {
            "GA" => 0x1000_0000,
            "GR" => 0x8000_0000,
            "GW" => 0x4000_0000,
            "GX" => 0x2000_0000,
            "RC" => 0x2_0000,
            "SD" => 0x1_0000,
            "WD" => 0x4_0000,
            "WO" => 0x8_0000,
            "FA" => 0x1F_01FF,
            "FR" => 0x12_0089,
            "FW" => 0x12_0116,
            "FX" => 0x12_00A0,
            "CC" => 0x1,
            "DC" => 0x2,
            "LC" => 0x4,
            "SW" => 0x8,
            "RP" => 0x10,
            "WP" => 0x20,
            "DT" => 0x40,
            "LO" => 0x80,
            "CR" => 0x100,
            _ => return None,
        };
        Some(mask | bits)
    })
}

/// Checks the descriptors of a directory followed by those of each directory above it.
fn check(user: &str, chain: &[(&str, &str)]) -> Result<(), String> {
    let trusted = |sid: &str| sid == user || TRUSTED.contains(&sid);
    for (n, (path, sddl)) in chain.iter().enumerate() {
        let (owner, dacl) =
            parse(sddl).map_err(|e| format!("cannot read the ACL of {path}: {e}"))?;
        let dacl = dacl.ok_or_else(|| format!("{path} has no access control"))?;
        if !trusted(&owner) {
            return Err(format!("{path} is owned by another account"));
        }
        // On the directory itself every right counts: other users could open it or what is
        // created inside. Above it, only rights to replace something on the path count.
        let shared = dacl.iter().any(|ace| {
            ace.allow
                && !trusted(&ace.sid)
                && (n == 0 || !ace.inherit_only && ace.rights.is_none_or(|r| r & TAKEOVER != 0))
        });
        if shared {
            return Err(format!("{path} is accessible to other users"));
        }
    }
    Ok(())
}

/// The SID in `whoami /user /fo csv /nh` output: `"domain\user","S-1-5-21-…"`.
fn parse_whoami(output: &str) -> Option<String> {
    let sid = output.trim().rsplit(',').next()?.trim_matches('"');
    let valid =
        sid.starts_with("S-1-") && sid[2..].bytes().all(|b| b.is_ascii_digit() || b == b'-');
    valid.then(|| sid.to_owned())
}

#[cfg(windows)]
pub fn verify_private(dir: &std::path::Path) -> Result<(), String> {
    use std::{
        os::windows::fs::MetadataExt,
        path::{Component, Prefix},
    };
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    let local = matches!(
        dir.components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_))
    );
    if !local
        || dir
            .components()
            .any(|c| matches!(c, Component::CurDir | Component::ParentDir))
    {
        return Err(format!("{} is not a plain local path", dir.display()));
    }
    let chain: Vec<_> = dir.ancestors().collect();
    for path in &chain {
        let meta = std::fs::symlink_metadata(path)
            .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(format!("{} is a link", path.display()));
        }
    }
    let paths: Vec<_> = chain.iter().map(|p| p.to_string_lossy()).collect();
    let user = parse_whoami(&tool(
        r"System32\whoami.exe",
        &["/user", "/fo", "csv", "/nh"],
        "",
    )?)
    .ok_or("cannot read the current user")?;
    let sddls = tool(
        r"System32\WindowsPowerShell\v1.0\powershell.exe",
        &[
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference = 'Stop'; \
             foreach ($p in $env:ROWTRAIL_ACL_PATHS -split [char]10) { (Get-Acl -LiteralPath $p).Sddl }",
        ],
        &paths.join("\n"),
    )?;
    let sddls: Vec<_> = sddls
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if sddls.len() != paths.len() {
        return Err("cannot read the ACLs of the temporary directory".to_owned());
    }
    let chain: Vec<_> = paths.iter().map(|p| p.as_ref()).zip(sddls).collect();
    check(&user, &chain)
}

/// Runs an inbox tool from the Windows directory and returns its output.
#[cfg(windows)]
fn tool(relative: &str, args: &[&str], acl_paths: &str) -> Result<String, String> {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    let path = std::path::Path::new(&root).join(relative);
    let output = std::process::Command::new(&path)
        .args(args)
        .env("ROWTRAIL_ACL_PATHS", acl_paths)
        .env_remove("ROWTRAIL_DEV_TOKEN")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("cannot run {}: {e}", path.display()))?;
    if !output.status.success() {
        return Err(format!("{} ended with {}", path.display(), output.status));
    }
    String::from_utf8(output.stdout).map_err(|_| format!("{} printed invalid text", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const USER: &str = "S-1-5-21-1-2-3-1001";
    const TI: &str = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

    /// The stock ACLs of `%TEMP%` and the directories above it, from the drive down.
    fn stock() -> Vec<(&'static str, String)> {
        let inherited = format!(
            "O:{USER}G:{USER}D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;{USER})"
        );
        vec![
            (r"C:\Users\u\AppData\Local\Temp", inherited.clone()),
            (r"C:\Users\u\AppData\Local", inherited.clone()),
            (r"C:\Users\u\AppData", inherited),
            (
                r"C:\Users\u",
                format!("O:SYG:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{USER})"),
            ),
            (
                r"C:\Users",
                "O:SYG:SYD:PAI(A;OICIIO;GA;;;SY)(A;;FA;;;SY)(A;OICIIO;GA;;;BA)(A;;FA;;;BA)\
                 (A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;BU)(A;OICI;0x1200a9;;;WD)(A;OICI;0x1200a9;;;AC)"
                    .to_owned(),
            ),
            (
                r"C:\",
                format!(
                    "O:{TI}G:{TI}D:PAI(A;OICIIO;GA;;;CO)(A;OICIIO;GA;;;SY)(A;;FA;;;SY)\
                     (A;OICIIO;GA;;;BA)(A;;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)"
                ),
            ),
        ]
    }

    fn verdict(chain: &[(&'static str, String)]) -> Result<(), String> {
        let chain: Vec<_> = chain.iter().map(|(p, s)| (*p, s.as_str())).collect();
        check(USER, &chain)
    }

    #[test]
    fn the_stock_temporary_directory_is_private() {
        assert_eq!(verdict(&stock()), Ok(()));
    }

    #[test]
    fn rejects_a_directory_other_users_can_open_or_replace() {
        let cases: [(usize, &str, &str); 7] = [
            // Users may read the directory itself, or what is created inside it.
            (0, "(A;OICIIO;FR;;;BU)", "Temp is accessible"),
            (
                0,
                "(A;;0x1200a9;;;S-1-5-21-1-2-3-1002)",
                "Temp is accessible",
            ),
            // Authenticated users may delete or rename a directory on the path.
            (2, "(A;OICI;0x1301bf;;;AU)", "AppData is accessible"),
            (4, "(A;;DT;;;BU)", r"C:\Users is accessible"),
            (4, "(A;;WD;;;WD)", r"C:\Users is accessible"),
            (
                5,
                "(A;;0x1301bf;;;S-1-5-21-1-2-3-1002)",
                r"C:\ is accessible",
            ),
            (3, "(XA;;ZZ;;;WD)", r"C:\Users\u is accessible"),
        ];
        for (at, ace, error) in cases {
            let mut chain = stock();
            chain[at].1.push_str(ace);
            let message = verdict(&chain).unwrap_err();
            assert!(message.contains(error), "{ace}: {message}");
        }
    }

    #[test]
    fn rejects_foreign_owners_and_missing_access_control() {
        let mut chain = stock();
        chain[1].1 = chain[1].1.replacen(USER, "S-1-5-21-1-2-3-1002", 1);
        assert!(verdict(&chain).unwrap_err().contains("owned by another"));
        let mut chain = stock();
        chain[0].1 = format!("O:{USER}D:NO_ACCESS_CONTROL");
        assert!(verdict(&chain).unwrap_err().contains("no access control"));
        let mut chain = stock();
        chain[0].1 = "garbage".to_owned();
        assert!(verdict(&chain).unwrap_err().contains("cannot read the ACL"));
    }

    #[test]
    fn reads_owners_given_as_sids_or_aliases() {
        let (owner, _) = parse(&format!("O:{USER}G:SYD:(A;;FA;;;SY)")).unwrap();
        assert_eq!(owner, USER);
        let (owner, dacl) = parse("O:BAG:SYD:PAI(A;;FA;;;SY)S:AI(AU;SA;FA;;;WD)").unwrap();
        assert_eq!((owner.as_str(), dacl.unwrap().len()), ("BA", 1));
    }

    #[test]
    fn deny_entries_and_rights_of_trusted_accounts_do_not_count() {
        let mut chain = stock();
        chain[0].1.push_str("(D;OICI;FA;;;WD)");
        chain[4].1.push_str("(A;;FA;;;S-1-5-18)");
        assert_eq!(verdict(&chain), Ok(()));
    }

    #[test]
    fn reads_the_sid_of_whoami() {
        let output = "\"pc\\juan\",\"S-1-5-21-1-2-3-1001\"\r\n";
        assert_eq!(parse_whoami(output).as_deref(), Some(USER));
        assert_eq!(parse_whoami("\"pc\\juan\",\"S-1-5-x\""), None);
        assert_eq!(parse_whoami(""), None);
    }
}
