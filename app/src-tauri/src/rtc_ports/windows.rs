//! Windows WebView2 reads UDP port policy from the environment options before
//! the first webview is created. The JS RTCPeerConnection API can't set it.
#![allow(non_snake_case)]

use super::PortRange;
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
};
use webview2_com::{
    CoreWebView2EnvironmentOptions, CreateCoreWebView2EnvironmentCompletedHandler,
    Microsoft::Web::WebView2::Win32::{
        CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2Environment,
        ICoreWebView2EnvironmentOptions, ICoreWebView2EnvironmentOptions_Impl,
    },
};
use windows::{
    core::{
        implement, interface, IUnknown, IUnknown_Vtbl, Result, BOOL, HRESULT, HSTRING, PCWSTR,
        PWSTR,
    },
    Win32::{
        Foundation::{E_INVALIDARG, E_POINTER, E_UNEXPECTED, S_OK},
        System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
    },
};

// WebView2Experimental.h from Microsoft.Web.WebView2 1.0.4438-prerelease.
// This optional interface is not yet exposed by webview2-com 0.39.
#[interface("2c0f597d-2958-5a94-82f9-c750cf86cb88")]
unsafe trait ICoreWebView2ExperimentalEnvironmentOptions: IUnknown {
    fn SetAllowedPortRange(&self, scope: i32, protocol: i32, min: i32, max: i32) -> HRESULT;
    fn GetEffectiveAllowedPortRange(
        &self,
        scope: i32,
        protocol: i32,
        min: *mut i32,
        max: *mut i32,
    ) -> HRESULT;
}
const WEB_RTC: i32 = 1;
const UDP: i32 = 0;

#[implement(
    ICoreWebView2EnvironmentOptions,
    ICoreWebView2ExperimentalEnvironmentOptions
)]
struct Options {
    base: ICoreWebView2EnvironmentOptions,
    ports: PortRange,
    queried: Arc<AtomicBool>,
}

impl ICoreWebView2ExperimentalEnvironmentOptions_Impl for Options_Impl {
    unsafe fn SetAllowedPortRange(&self, _: i32, _: i32, _: i32, _: i32) -> HRESULT {
        // Immutable after construction.
        windows::Win32::Foundation::E_NOTIMPL
    }

    unsafe fn GetEffectiveAllowedPortRange(
        &self,
        scope: i32,
        protocol: i32,
        min: *mut i32,
        max: *mut i32,
    ) -> HRESULT {
        if min.is_null() || max.is_null() {
            return E_POINTER;
        }
        if protocol != UDP || !matches!(scope, 0 | WEB_RTC) {
            return E_INVALIDARG;
        }
        if scope == WEB_RTC {
            *min = self.ports.min.into();
            *max = self.ports.max.into();
            self.queried.store(true, Ordering::Release);
        } else {
            *min = 0;
            *max = 0;
        }
        S_OK
    }
}

// Delegate string ownership, version and SSO defaults to webview2-com.
impl ICoreWebView2EnvironmentOptions_Impl for Options_Impl {
    fn AdditionalBrowserArguments(&self, out: *mut PWSTR) -> Result<()> {
        unsafe { self.base.AdditionalBrowserArguments(out) }
    }
    fn SetAdditionalBrowserArguments(&self, value: &PCWSTR) -> Result<()> {
        unsafe { self.base.SetAdditionalBrowserArguments(*value) }
    }
    fn Language(&self, out: *mut PWSTR) -> Result<()> {
        unsafe { self.base.Language(out) }
    }
    fn SetLanguage(&self, value: &PCWSTR) -> Result<()> {
        unsafe { self.base.SetLanguage(*value) }
    }
    fn TargetCompatibleBrowserVersion(&self, out: *mut PWSTR) -> Result<()> {
        unsafe { self.base.TargetCompatibleBrowserVersion(out) }
    }
    fn SetTargetCompatibleBrowserVersion(&self, value: &PCWSTR) -> Result<()> {
        unsafe { self.base.SetTargetCompatibleBrowserVersion(*value) }
    }
    fn AllowSingleSignOnUsingOSPrimaryAccount(&self, out: *mut BOOL) -> Result<()> {
        unsafe { self.base.AllowSingleSignOnUsingOSPrimaryAccount(out) }
    }
    fn SetAllowSingleSignOnUsingOSPrimaryAccount(&self, value: BOOL) -> Result<()> {
        unsafe {
            self.base
                .SetAllowSingleSignOnUsingOSPrimaryAccount(value.as_bool())
        }
    }
}

pub(super) fn environment(
    dir: &Path,
    ports: PortRange,
) -> webview2_com::Result<(ICoreWebView2Environment, bool)> {
    let queried = Arc::new(AtomicBool::new(false));
    let base = CoreWebView2EnvironmentOptions::default();
    unsafe {
        // Keep wry's autoplay behavior for calls and screen sharing.
        base.set_additional_browser_arguments(
            "--disable-features=msWebOOUI,msPdfOOUI --autoplay-policy=no-user-gesture-required"
                .into(),
        );
    }
    let options: ICoreWebView2EnvironmentOptions = Options {
        base: base.into(),
        ports,
        queried: queried.clone(),
    }
    .into();
    let (tx, rx) = mpsc::channel();
    unsafe {
        CreateCoreWebView2EnvironmentWithOptions(
            PCWSTR::null(),
            &HSTRING::from(dir),
            &options,
            &CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |hr, env| {
                let result = hr.and_then(|_| env.ok_or_else(|| E_POINTER.into()));
                tx.send(result).map_err(|_| E_UNEXPECTED.into())
            })),
        )?;
    }
    let env = webview2_com::wait_with_pump(rx)??;
    Ok((env, queried.load(Ordering::Acquire)))
}

// Hold the STA through window creation. Wry takes its own references
// as it creates each webview on this same thread.
pub(super) struct Apartment;
impl Apartment {
    pub(super) fn enter() -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        }
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}
