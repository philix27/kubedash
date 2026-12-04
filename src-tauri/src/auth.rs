//! Confirms that the person at the keyboard is the Mac's owner, with Touch ID
//! (or Apple Watch) where available and the login password otherwise.
//!
//! Uses LocalAuthentication's `LAContext` with the "device owner
//! authentication" policy, the same prompt System Settings shows.

/// Outcome of asking the user to authenticate.
#[derive(Debug, PartialEq, Eq)]
pub enum AuthOutcome {
    Authenticated,
    /// The user dismissed the prompt.
    Cancelled,
}

/// Shows the system prompt "kubedash is trying to {reason}." and waits for the
/// answer. Blocks the calling thread: call it from `spawn_blocking`, never
/// from the main thread.
#[cfg(target_os = "macos")]
pub fn authenticate_owner(reason: &str) -> Result<AuthOutcome, String> {
    use std::sync::mpsc;

    use block2::RcBlock;
    use objc2::{
        class, msg_send,
        rc::Retained,
        runtime::{AnyObject, Bool},
    };
    use objc2_foundation::{NSError, NSString};

    #[link(name = "LocalAuthentication", kind = "framework")]
    unsafe extern "C" {}

    /// `LAPolicyDeviceOwnerAuthentication`: biometrics or watch, falling back
    /// to the account password.
    const POLICY: isize = 2;
    /// `LAErrorUserCancel`, `LAErrorSystemCancel`, `LAErrorAppCancel`.
    const CANCEL_CODES: [isize; 3] = [-2, -4, -9];

    // SAFETY: LAContext is a plain NSObject subclass; `new` returns a retained
    // instance. Selectors and argument types below match LAContext.h.
    let context: Retained<AnyObject> = unsafe { msg_send![class!(LAContext), new] };

    let available: Result<(), Retained<NSError>> =
        unsafe { msg_send![&*context, canEvaluatePolicy: POLICY, error: _] };
    if let Err(e) = available {
        return Err(format!(
            "This Mac can't confirm your identity ({}). Set a login password or Touch ID first.",
            e.localizedDescription()
        ));
    }

    let (tx, rx) = mpsc::channel::<Result<AuthOutcome, String>>();
    // Called once, on a private queue, when the prompt is answered.
    let reply = RcBlock::new(move |success: Bool, error: *mut NSError| {
        let outcome = if success.as_bool() {
            Ok(AuthOutcome::Authenticated)
        } else {
            // SAFETY: when not null, `error` is a valid NSError for the
            // duration of the callback.
            match unsafe { error.as_ref() } {
                Some(e) if CANCEL_CODES.contains(&e.code()) => Ok(AuthOutcome::Cancelled),
                Some(e) => Err(e.localizedDescription().to_string()),
                None => Err("authentication failed".to_string()),
            }
        };
        let _ = tx.send(outcome);
    });
    let reason = NSString::from_str(reason);
    let _: () = unsafe {
        msg_send![&*context, evaluatePolicy: POLICY, localizedReason: &*reason, reply: &*reply]
    };

    // `context` stays alive until the reply arrives.
    rx.recv().unwrap_or_else(|_| Err("authentication was interrupted".to_string()))
}

#[cfg(not(target_os = "macos"))]
pub fn authenticate_owner(_reason: &str) -> Result<AuthOutcome, String> {
    Err("Confirming your identity is only supported on macOS.".to_string())
}
