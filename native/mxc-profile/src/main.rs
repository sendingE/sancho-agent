use std::io::{self, Read, Write};
use std::process::ExitCode;

use mxc_sdk::mxc_common::config_parser::load_mxc_request_from_json;
use mxc_sdk::mxc_common::logger::{Logger, Mode};
use mxc_sdk::mxc_common::models::ContainmentBackend;
use mxc_sdk::mxc_common::state_aware_request::MxcRequest;
use mxc_sdk::mxc_contract::ContractVersion;
use mxc_sdk::seatbelt_common::profile_builder::build_profile_with_proxy;

fn render_profile(input: &str) -> Result<String, &'static str> {
    // MXC's parser can log request details. Keep them out of both output streams.
    let mut logger = Logger::new(Mode::Buffer);
    let parsed = load_mxc_request_from_json(input, &mut logger)
        .map_err(|_| "Invalid MXC profile request.")?;
    let MxcRequest::OneShot(request) = parsed else {
        return Err("Expected an MXC 1.0.0 Seatbelt one-shot request.");
    };
    if request.source_contract != Some(ContractVersion::V1_0_0)
        || request.containment != ContainmentBackend::Seatbelt
    {
        return Err("Expected an MXC 1.0.0 Seatbelt one-shot request.");
    }
    if request
        .seatbelt
        .as_ref()
        .is_some_and(|seatbelt| seatbelt.profile_override.is_some())
    {
        return Err("The MXC profile request must use the generated profile.");
    }
    build_profile_with_proxy(&request, request.policy.network_proxy.address.as_ref())
        .map_err(|_| "MXC could not generate the Seatbelt profile.")
}

fn run() -> Result<(), &'static str> {
    let mut input = String::new();
    io::stdin()
        .lock()
        .read_to_string(&mut input)
        .map_err(|_| "Could not read the MXC profile request.")?;
    let profile = render_profile(&input)?;
    io::stdout()
        .lock()
        .write_all(profile.as_bytes())
        .map_err(|_| "Could not write the MXC profile.")
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            let _ = writeln!(io::stderr().lock(), "{message}");
            ExitCode::FAILURE
        }
    }
}
