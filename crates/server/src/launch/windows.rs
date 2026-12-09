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

/// Checks what PowerShell printed for `paths`, a directory followed by each directory above
/// it: the root's drive type, this user's SID, then the SDDL of each path, one per line.
fn check_output(paths: &[&str], output: &str) -> Result<(), String> {
    let mut lines = output.lines().map(str::trim).filter(|l| !l.is_empty());
    if !matches!(lines.next(), Some("Fixed" | "Removable" | "Ram")) {
        return Err("cannot establish that the temporary drive is local".to_owned());
    }
    let user = lines.next().unwrap_or_default();
    if !(user.starts_with("S-1-") && user[2..].bytes().all(|b| b.is_ascii_digit() || b == b'-')) {
        return Err("cannot read the current user".to_owned());
    }
    let sddls: Vec<_> = lines.collect();
    if sddls.len() != paths.len() {
        return Err("cannot read the ACLs of the temporary directory".to_owned());
    }
    let chain: Vec<_> = paths.iter().copied().zip(sddls).collect();
    check(user, &chain)
}

#[cfg(windows)]
pub fn verify_private(dir: &std::path::Path) -> Result<(), String> {
    use std::{
        os::windows::fs::MetadataExt,
        path::{Component, Prefix},
    };
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    let drive_letter = matches!(
        dir.components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_))
    );
    if !drive_letter
        || !dir.is_absolute()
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
    // A SID and SDDL are ASCII, so the output does not depend on the console code page.
    const SCRIPT: &str = "$ErrorActionPreference = 'Stop'; \
        $paths = $env:ROWTRAIL_ACL_PATHS -split [char]10; \
        [IO.DriveInfo]::new($paths[-1]).DriveType.ToString(); \
        [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; \
        foreach ($p in $paths) { (Get-Acl -LiteralPath $p).Sddl }";
    let paths: Vec<_> = chain.iter().map(|p| p.to_string_lossy()).collect();
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    let powershell =
        std::path::Path::new(&root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let output = super::command(&powershell)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            SCRIPT,
        ])
        // An environment variable carries any path intact, unlike the command line.
        .env("ROWTRAIL_ACL_PATHS", paths.join("\n"))
        .output()
        .map_err(|e| format!("cannot run {}: {e}", powershell.display()))?;
    if !output.status.success() {
        return Err(format!(
            "{} ended with {}",
            powershell.display(),
            output.status
        ));
    }
    let output = String::from_utf8(output.stdout)
        .map_err(|_| format!("{} printed invalid text", powershell.display()))?;
    let paths: Vec<_> = paths.iter().map(|p| p.as_ref()).collect();
    check_output(&paths, &output)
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
        let cases: [(usize, &str, &str); 9] = [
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
            (4, "(A;;WO;;;BU)", r"C:\Users is accessible"),
            (4, "(A;;GA;;;BU)", r"C:\Users is accessible"),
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
    fn reads_the_user_and_one_descriptor_per_path_from_the_script() {
        let chain = stock();
        let paths: Vec<_> = chain.iter().map(|(p, _)| *p).collect();
        let sddls: String = chain.iter().map(|(_, s)| format!("{s}\r\n")).collect();
        assert_eq!(
            check_output(&paths, &format!("Fixed\r\n{USER}\r\n{sddls}")),
            Ok(())
        );
        for drive_type in ["Network", "Unknown", "NoRootDirectory", "CDRom", ""] {
            let output = format!("{drive_type}\r\n{USER}\r\n{sddls}");
            assert!(
                check_output(&paths, &output)
                    .unwrap_err()
                    .contains("drive is local")
            );
        }
        // The descriptors are checked against the user the script printed.
        let other = check_output(&paths, &format!("Fixed\r\nS-1-5-21-1-2-3-1002\r\n{sddls}"));
        assert!(other.unwrap_err().contains("owned by another"));
        for (output, error) in [
            (format!("Fixed\r\nS-1-5-x\r\n{sddls}"), "current user"),
            (format!("Fixed\r\n{sddls}"), "current user"),
            (String::new(), "drive is local"),
            (
                format!("Fixed\r\n{USER}\r\n{}", chain[0].1),
                "cannot read the ACLs",
            ),
            (
                format!("Fixed\r\n{USER}\r\n{sddls}{}\r\n", chain[0].1),
                "cannot read the ACLs",
            ),
        ] {
            let message = check_output(&paths, &output).unwrap_err();
            assert!(message.contains(error), "{output:?}: {message}");
        }
    }
}
