//! Pure validation used by the independently authorized native command.
//! Nothing here reads, persists, logs or invokes a team runtime.
use serde::Serialize;

const MAX_SERIALIZED_BYTES: usize = 1024 * 1024;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub(crate) enum NativeProjectionValidation {
    Valid,
    Invalid { code: ValidationErrorCode },
    Unsupported,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ValidationErrorCode {
    InvalidProjection,
    InputTooLarge,
}

pub(crate) fn validate_serialized_projection(
    authorized: bool,
    serialized: &str,
) -> NativeProjectionValidation {
    if !authorized {
        return NativeProjectionValidation::Unsupported;
    }
    if serialized.len() > MAX_SERIALIZED_BYTES {
        return NativeProjectionValidation::Invalid {
            code: ValidationErrorCode::InputTooLarge,
        };
    }
    match team_domain::wire::validate_projection_json(serialized) {
        Ok(_) => NativeProjectionValidation::Valid,
        Err(_) => NativeProjectionValidation::Invalid {
            // Do not reflect caller-controlled payload data or parser diagnostics.
            code: ValidationErrorCode::InvalidProjection,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &str = r#"{"schemaVersion":1,"teamId":"example","incarnationId":null,"revision":null,"workers":[]}"#;

    #[test]
    fn validates_only_bounded_authorized_wire_input() {
        assert_eq!(
            validate_serialized_projection(false, VALID),
            NativeProjectionValidation::Unsupported
        );
        assert_eq!(
            validate_serialized_projection(true, VALID),
            NativeProjectionValidation::Valid
        );
        for bad in [
            "{}",
            r#"{"schemaVersion":2,"teamId":"example","incarnationId":null,"revision":null,"workers":[]}"#,
            r#"{"schemaVersion":1,"teamId":"example","revision":null,"workers":[]}"#,
            r#"{"schemaVersion":1,"teamId":"example","incarnationId":null,"revision":null,"workers":[],"unexpected":true}"#,
        ] {
            assert_eq!(
                validate_serialized_projection(true, bad),
                NativeProjectionValidation::Invalid {
                    code: ValidationErrorCode::InvalidProjection
                }
            );
        }
        assert_eq!(
            validate_serialized_projection(true, &"中".repeat(MAX_SERIALIZED_BYTES / 3 + 1)),
            NativeProjectionValidation::Invalid {
                code: ValidationErrorCode::InputTooLarge
            }
        );
    }

    #[test]
    fn returns_only_typed_status_without_echoing_input() {
        assert_eq!(
            serde_json::to_value(validate_serialized_projection(true, "sensitive-input")).unwrap(),
            serde_json::json!({"status":"invalid","code":"invalid-projection"})
        );
        assert_eq!(
            serde_json::to_value(validate_serialized_projection(false, "sensitive-input")).unwrap(),
            serde_json::json!({"status":"unsupported"})
        );
    }
}
