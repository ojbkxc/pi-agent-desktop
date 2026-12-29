//! OS presentation identities. Only the independent development config
//! gets a distinct namespace; compatible edition keeps its existing names.
pub(crate) struct DesktopIdentity {
    independent: bool,
    product_name: String,
    identifier: String,
}

impl DesktopIdentity {
    pub(crate) fn new(independent: bool, product_name: Option<&str>, identifier: &str) -> Self {
        Self {
            independent,
            product_name: if independent {
                product_name
                    .expect("independent development config requires a product name")
                    .into()
            } else {
                "Pi Agent".into()
            },
            identifier: identifier.into(),
        }
    }

    pub(crate) fn product_name(&self) -> &str {
        &self.product_name
    }

    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub(crate) fn tray_id(&self) -> &str {
        if self.independent {
            &self.identifier
        } else {
            "pi-agent-desktop"
        }
    }

    // The development edition uses its embedded pixmap, not the compatible
    // edition's icon already installed in the system icon theme.
    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn tray_icon_name(&self) -> &str {
        if self.independent {
            ""
        } else {
            "pi-agent-desktop"
        }
    }

    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub(crate) fn tray_label(&self, action: &str) -> String {
        format!("{action} {}", self.product_name)
    }

    pub(crate) fn menu_id(&self, action: &str) -> String {
        if self.independent {
            format!("{}:{action}", self.identifier)
        } else {
            action.into()
        }
    }

    pub(crate) fn menu_action(&self, event_id: &str) -> Option<&'static str> {
        ["new-session", "settings-general", "settings-models"]
            .into_iter()
            .find(|action| self.menu_id(action) == event_id)
    }
}

#[cfg(test)]
mod tests {
    use super::DesktopIdentity;

    #[test]
    fn compatible_edition_keeps_native_shell_identity_even_if_caller_supplies_other_labels() {
        let stable = DesktopIdentity::new(false, Some("Not stable"), "example.other");
        assert_eq!(stable.product_name(), "Pi Agent");
        assert_eq!(stable.tray_id(), "pi-agent-desktop");
        assert_eq!(stable.tray_icon_name(), "pi-agent-desktop");
        assert_eq!(stable.tray_label("Show"), "Show Pi Agent");
        assert_eq!(stable.tray_label("Quit"), "Quit Pi Agent");
        assert_eq!(stable.menu_id("show"), "show");
        assert_eq!(stable.menu_action("new-session"), Some("new-session"));
    }

    #[test]
    fn independent_identity_uses_config_and_cannot_accept_compatible_menu_ids() {
        let independent =
            DesktopIdentity::new(true, Some("Fixture development"), "com.example.dev");
        assert_eq!(independent.product_name(), "Fixture development");
        assert_eq!(independent.tray_id(), "com.example.dev");
        assert_eq!(independent.tray_icon_name(), "");
        assert_eq!(independent.tray_label("Show"), "Show Fixture development");
        assert_eq!(independent.menu_id("quit"), "com.example.dev:quit");
        for action in ["new-session", "settings-general", "settings-models"] {
            assert_eq!(
                independent.menu_action(&independent.menu_id(action)),
                Some(action)
            );
            assert_eq!(independent.menu_action(action), None);
        }
        assert_eq!(independent.menu_action("com.other:new-session"), None);
    }
}
