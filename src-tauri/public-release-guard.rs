//! Reserved offline public PIXH identity. Neither the compatible runtime nor
//! the private development runtime is a substitute for a public PIXH build.
//! Keep the check identical in build.rs and native startup.
pub fn reserved_pixh_identity(
    identifier: Option<&str>,
    product_name: Option<&str>,
    main_binary_name: Option<&str>,
) -> bool {
    fn matches(value: Option<&str>, reserved: &str) -> bool {
        value.is_some_and(|name| name.trim().eq_ignore_ascii_case(reserved))
    }
    matches(identifier, "com.ojbkxc.pixh")
        || matches(product_name, "PIXH")
        || matches(main_binary_name, "pixh")
        || matches(main_binary_name, "pixh.exe")
}

#[cfg(test)]
mod tests {
    use super::reserved_pixh_identity;

    #[test]
    fn rejects_each_public_identity_independently_and_case_insensitively() {
        for (id, product, binary) in [
            (Some("com.ojbkxc.pixh"), None, None),
            (Some("COM.OJBKXC.PIXH"), Some("Pi Agent"), None),
            (Some("com.abcwyc.pi-agent"), Some(" PIXH "), None),
            (None, None, Some("PiXh")),
            (None, None, Some("PIXH.exe")),
        ] {
            assert!(reserved_pixh_identity(id, product, binary));
        }
    }

    #[test]
    fn current_stable_and_independent_development_identities_are_not_reserved() {
        assert!(!reserved_pixh_identity(
            Some("com.abcwyc.pi-agent"),
            Some("Pi Agent"),
            Some("pi-agent-desktop")
        ));
        assert!(!reserved_pixh_identity(
            Some("com.ojbkxc.pi-agent-independent-dev"),
            Some("PIXH (Development)"),
            Some("pi-agent-desktop")
        ));
        assert!(!reserved_pixh_identity(None, None, None));
    }
}
