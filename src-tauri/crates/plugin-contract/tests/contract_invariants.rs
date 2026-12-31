use std::collections::BTreeSet;

use plugin_contract::{
    decode_format_tool_output, decode_propose_review_output, decode_redact_context_output,
    negotiate, Capability, ContractError, Entrypoint, FormatToolOutputInput, HostApiVersion,
    HostOffer, LicenseId, PluginId, PluginManifestV1, PluginVersion, ProposeReviewInput,
    RedactContextInput, ResourceCeilings, Sha256Hex, SignerId, UserGrant,
    MAX_DATA_PACK_PAYLOAD_BYTES, MAX_FUEL, MAX_IO_BYTES, MAX_MANIFEST_BYTES, MAX_MEMORY_PAGES,
    MAX_WALL_MS, MAX_WASM_PAYLOAD_BYTES, MIN_MEMORY_PAGES,
};

fn build_manifest(
    kind: &str,
    abi: &str,
    payload_bytes: u32,
    entrypoints: &str,
    required: &str,
    optional: &str,
    ceilings: &str,
) -> String {
    format!(
        concat!(
            r#"{{"schema_version":1,"id":"pi.test.plugin","version":"1.0.0","#,
            r#""kind":"{}","abi":"{}","#,
            r#""host_api":{{"major":1,"min_minor":1,"max_minor":3}},"#,
            r#""payload_bytes":{},"#,
            r#""payload_sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","#,
            r#""signer_id":"pi_signer-1","#,
            r#""entrypoints":[{}],"#,
            r#""required_capabilities":[{}],"#,
            r#""optional_capabilities":[{}],"#,
            r#""ceilings":{},"#,
            r#""license":"MIT","#,
            r#""source_sha256":"fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"}}"#
        ),
        kind, abi, payload_bytes, entrypoints, required, optional, ceilings
    )
}

#[test]
fn rejects_empty_oversized_and_invalid_utf8_manifests() {
    assert_eq!(
        PluginManifestV1::decode_canonical(b"").unwrap_err(),
        ContractError::EmptyInput
    );
    let huge = vec![b'a'; MAX_MANIFEST_BYTES + 1];
    assert_eq!(
        PluginManifestV1::decode_canonical(&huge).unwrap_err(),
        ContractError::TooLarge
    );
    assert_eq!(
        PluginManifestV1::decode_canonical(&[0xff, 0xfe]).unwrap_err(),
        ContractError::InvalidUtf8
    );
}

#[test]
fn rejects_unsupported_schema_version_and_inverted_host_api_range() {
    let v2 = build_manifest(
        "data_pack",
        "data_v1",
        16,
        "",
        "",
        "",
        r#"{"input_bytes":0,"output_bytes":0,"memory_pages":0,"fuel":0,"wall_ms":0}"#,
    )
    .replace(r#""schema_version":1"#, r#""schema_version":2"#);
    assert_eq!(
        PluginManifestV1::decode_canonical(v2.as_bytes()).unwrap_err(),
        ContractError::UnsupportedSchemaVersion
    );

    let inverted = build_manifest(
        "data_pack",
        "data_v1",
        16,
        "",
        "",
        "",
        r#"{"input_bytes":0,"output_bytes":0,"memory_pages":0,"fuel":0,"wall_ms":0}"#,
    )
    .replace(
        r#""min_minor":1,"max_minor":3"#,
        r#""min_minor":3,"max_minor":1"#,
    );
    assert_eq!(
        PluginManifestV1::decode_canonical(inverted.as_bytes()).unwrap_err(),
        ContractError::Malformed
    );
}

#[test]
fn enforces_exact_payload_limits_for_wasm_and_data_pack() {
    let wasm_ceilings = format!(
        r#"{{"input_bytes":{MAX_IO_BYTES},"output_bytes":{MAX_IO_BYTES},"memory_pages":{MAX_MEMORY_PAGES},"fuel":{MAX_FUEL},"wall_ms":{MAX_WALL_MS}}}"#
    );
    let ok_wasm = build_manifest(
        "core_wasm",
        "core1_v1",
        MAX_WASM_PAYLOAD_BYTES,
        r#""redact_context""#,
        r#""redact_context""#,
        "",
        &wasm_ceilings,
    );
    assert!(PluginManifestV1::decode_canonical(ok_wasm.as_bytes()).is_ok());

    let over_wasm = build_manifest(
        "core_wasm",
        "core1_v1",
        MAX_WASM_PAYLOAD_BYTES + 1,
        r#""redact_context""#,
        r#""redact_context""#,
        "",
        &wasm_ceilings,
    );
    assert_eq!(
        PluginManifestV1::decode_canonical(over_wasm.as_bytes()).unwrap_err(),
        ContractError::TooLarge
    );

    let zero_pack = build_manifest(
        "data_pack",
        "data_v1",
        0,
        "",
        "",
        "",
        r#"{"input_bytes":0,"output_bytes":0,"memory_pages":0,"fuel":0,"wall_ms":0}"#,
    );
    assert_eq!(
        PluginManifestV1::decode_canonical(zero_pack.as_bytes()).unwrap_err(),
        ContractError::TooLarge
    );

    let max_pack = build_manifest(
        "data_pack",
        "data_v1",
        MAX_DATA_PACK_PAYLOAD_BYTES,
        "",
        "",
        "",
        r#"{"input_bytes":0,"output_bytes":0,"memory_pages":0,"fuel":0,"wall_ms":0}"#,
    );
    assert!(PluginManifestV1::decode_canonical(max_pack.as_bytes()).is_ok());

    let over_pack = build_manifest(
        "data_pack",
        "data_v1",
        MAX_DATA_PACK_PAYLOAD_BYTES + 1,
        "",
        "",
        "",
        r#"{"input_bytes":0,"output_bytes":0,"memory_pages":0,"fuel":0,"wall_ms":0}"#,
    );
    assert_eq!(
        PluginManifestV1::decode_canonical(over_pack.as_bytes()).unwrap_err(),
        ContractError::TooLarge
    );
}

#[test]
fn data_pack_rejects_nonzero_ceilings_or_entrypoints() {
    let with_ceilings = build_manifest(
        "data_pack",
        "data_v1",
        1024,
        "",
        "",
        "",
        r#"{"input_bytes":1,"output_bytes":0,"memory_pages":0,"fuel":0,"wall_ms":0}"#,
    );
    assert_eq!(
        PluginManifestV1::decode_canonical(with_ceilings.as_bytes()).unwrap_err(),
        ContractError::InvalidCeilings
    );

    let with_entrypoint = build_manifest(
        "data_pack",
        "data_v1",
        1024,
        r#""redact_context""#,
        r#""redact_context""#,
        "",
        r#"{"input_bytes":0,"output_bytes":0,"memory_pages":0,"fuel":0,"wall_ms":0}"#,
    );
    assert_eq!(
        PluginManifestV1::decode_canonical(with_entrypoint.as_bytes()).unwrap_err(),
        ContractError::CapabilityEntrypointMismatch
    );
}

#[test]
fn optional_only_manifest_requires_at_least_one_eligible_entrypoint() {
    let json = build_manifest(
        "core_wasm",
        "core1_v1",
        1024,
        r#""format_tool_output","redact_context""#,
        "",
        r#""format_tool_output","redact_context""#,
        r#"{"input_bytes":4096,"output_bytes":4096,"memory_pages":16,"fuel":100000,"wall_ms":500}"#,
    );
    let manifest = PluginManifestV1::decode_canonical(json.as_bytes()).expect("valid");
    let host = HostOffer::new(
        HostApiVersion { major: 1, minor: 2 },
        [Capability::FormatToolOutput, Capability::RedactContext],
        manifest.ceilings(),
    )
    .expect("host");

    assert_eq!(
        negotiate(&manifest, &host, &UserGrant::new([])).unwrap_err(),
        ContractError::NoEligibleEntrypoint
    );

    let offer = negotiate(
        &manifest,
        &host,
        &UserGrant::new([Capability::FormatToolOutput]),
    )
    .expect("single optional entrypoint eligible");
    assert_eq!(
        offer.eligible_entrypoints(),
        &BTreeSet::from([Entrypoint::FormatToolOutput])
    );
    assert_eq!(
        offer.effective_capabilities(),
        &BTreeSet::from([Capability::FormatToolOutput])
    );
}

#[test]
fn host_api_minor_boundaries_are_inclusive() {
    let json = build_manifest(
        "core_wasm",
        "core1_v1",
        1024,
        r#""redact_context""#,
        r#""redact_context""#,
        "",
        r#"{"input_bytes":4096,"output_bytes":4096,"memory_pages":16,"fuel":100000,"wall_ms":500}"#,
    );
    let manifest = PluginManifestV1::decode_canonical(json.as_bytes()).expect("valid");
    let grant = UserGrant::new([Capability::RedactContext]);

    for (minor, expected_ok) in [(0, false), (1, true), (2, true), (3, true), (4, false)] {
        let host = HostOffer::new(
            HostApiVersion { major: 1, minor },
            [Capability::RedactContext],
            manifest.ceilings(),
        )
        .expect("host");
        let res = negotiate(&manifest, &host, &grant);
        assert_eq!(res.is_ok(), expected_ok, "minor={minor}");
        if !expected_ok {
            assert_eq!(res.unwrap_err(), ContractError::IncompatibleHostApi);
        }
    }
}

#[test]
fn host_offer_rejects_zero_major_or_out_of_range_ceilings() {
    let valid_ceilings = ResourceCeilings {
        input_bytes: 1024,
        output_bytes: 1024,
        memory_pages: MIN_MEMORY_PAGES,
        fuel: 10_000,
        wall_ms: 100,
    };
    assert_eq!(
        HostOffer::new(
            HostApiVersion { major: 0, minor: 0 },
            [Capability::RedactContext],
            valid_ceilings,
        )
        .unwrap_err(),
        ContractError::Malformed
    );
    assert_eq!(
        HostOffer::new(
            HostApiVersion { major: 1, minor: 0 },
            [Capability::RedactContext],
            ResourceCeilings {
                wall_ms: MAX_WALL_MS + 1,
                ..valid_ceilings
            },
        )
        .unwrap_err(),
        ContractError::InvalidCeilings
    );
}

#[test]
fn validated_newtype_syntax_boundaries() {
    assert!(PluginId::parse("a").is_ok());
    assert!(PluginId::parse("pi.context-v1.redact2").is_ok());
    for bad in ["", "Pi.bad", "pi..bad", "pi.-bad", "pi.bad-", "pi/bad"] {
        assert_eq!(PluginId::parse(bad).unwrap_err(), ContractError::Malformed);
    }

    assert!(SignerId::parse("pi_official-1").is_ok());
    for bad in ["", "UPPER", "has.dot", "has space"] {
        assert_eq!(SignerId::parse(bad).unwrap_err(), ContractError::Malformed);
    }

    assert!(LicenseId::parse("MIT").is_ok());
    assert!(LicenseId::parse("Apache-2.0").is_ok());
    for bad in ["", "-MIT", "MIT OR Apache-2.0"] {
        assert_eq!(LicenseId::parse(bad).unwrap_err(), ContractError::Malformed);
    }

    assert!(Sha256Hex::parse(&"0".repeat(64)).is_ok());
    assert_eq!(
        Sha256Hex::parse(&"A".repeat(64)).unwrap_err(),
        ContractError::Malformed
    );
    assert_eq!(
        Sha256Hex::parse(&"0".repeat(63)).unwrap_err(),
        ContractError::Malformed
    );

    assert_eq!(
        PluginVersion::parse("0.0.0").expect("0.0.0").parts(),
        [0, 0, 0]
    );
    assert_eq!(
        PluginVersion::parse("1.2").unwrap_err(),
        ContractError::Malformed
    );
    assert_eq!(
        PluginVersion::parse("1.2.3.4").unwrap_err(),
        ContractError::Malformed
    );
}

#[test]
fn input_encoding_enforces_narrowed_host_input_ceiling_and_output_rejects_empty_or_wrong_kind() {
    let json = build_manifest(
        "core_wasm",
        "core1_v1",
        1024,
        r#""format_tool_output","propose_review_findings","redact_context""#,
        r#""format_tool_output","propose_review_findings","redact_context""#,
        "",
        r#"{"input_bytes":65536,"output_bytes":65536,"memory_pages":64,"fuel":1000000,"wall_ms":1000}"#,
    );
    let manifest = PluginManifestV1::decode_canonical(json.as_bytes()).expect("valid");
    let caps = [
        Capability::FormatToolOutput,
        Capability::ProposeReviewFindings,
        Capability::RedactContext,
    ];
    let host = HostOffer::new(
        HostApiVersion { major: 1, minor: 1 },
        caps,
        ResourceCeilings {
            input_bytes: 96,
            output_bytes: 256,
            memory_pages: 32,
            fuel: 100_000,
            wall_ms: 500,
        },
    )
    .expect("host");
    let offer = negotiate(&manifest, &host, &UserGrant::new(caps)).expect("offer");

    let large_redact = RedactContextInput::new("a".repeat(200), 8).expect("valid input");
    assert_eq!(
        large_redact
            .encode_for_offer(&offer, &manifest)
            .unwrap_err(),
        ContractError::TooLarge
    );

    let large_format = FormatToolOutputInput::new("bash", "b".repeat(200)).expect("valid input");
    assert_eq!(
        large_format
            .encode_for_offer(&offer, &manifest)
            .unwrap_err(),
        ContractError::TooLarge
    );

    let large_review =
        ProposeReviewInput::new("src/main.rs", "c".repeat(200)).expect("valid input");
    assert_eq!(
        large_review
            .encode_for_offer(&offer, &manifest)
            .unwrap_err(),
        ContractError::TooLarge
    );

    // Empty guest outputs fail closed across all schemas.
    assert_eq!(
        decode_redact_context_output(b"", &offer, &manifest).unwrap_err(),
        ContractError::EmptyInput
    );
    assert_eq!(
        decode_format_tool_output(b"", &offer, &manifest).unwrap_err(),
        ContractError::EmptyInput
    );
    assert_eq!(
        decode_propose_review_output(b"", &offer, &manifest).unwrap_err(),
        ContractError::EmptyInput
    );

    // Cross-kind response injection fails closed.
    let wrong_kind =
        br#"{"version":1,"kind":"redact_context","title":"t","summary":"s","sections":[]}"#;
    assert_eq!(
        decode_format_tool_output(wrong_kind, &offer, &manifest).unwrap_err(),
        ContractError::SchemaViolation
    );
}
