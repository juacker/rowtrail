//! The desktop owns the dialog. Only its selected local file URI crosses into Rowtrail.
use crate::api::ApiError;
use axum::http::StatusCode;
use rowtrail_core::source::ConnectionSpec;

fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "picker_unavailable",
        "The desktop file chooser is unavailable.",
    )
}

#[derive(Default)]
pub(crate) struct Picker {
    #[cfg(target_os = "linux")]
    active: std::sync::Arc<tokio::sync::Mutex<()>>,
    #[cfg(target_os = "linux")]
    stopping: tokio::sync::watch::Sender<bool>,
}

impl Picker {
    pub(crate) fn stop(&self) {
        #[cfg(target_os = "linux")]
        self.stopping.send_replace(true);
    }

    #[cfg(not(target_os = "linux"))]
    pub(crate) async fn pick(&self) -> Result<Option<ConnectionSpec>, ApiError> {
        Err(unavailable())
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use futures_util::StreamExt;
    use std::{collections::HashMap, env, time::Duration};
    use tokio::{sync::oneshot, time::timeout};
    use zbus::{
        Connection, OwnedObjectPath, OwnedVariant, Proxy, Type, Variant, fdo::DBusProxy,
        names::WellKnownName,
    };

    const PORTAL: &str = "org.freedesktop.portal.Desktop";
    const DESKTOP: &str = "/org/freedesktop/portal/desktop";
    const REQUEST: &str = "org.freedesktop.portal.Request";
    const INTERACTION_LIMIT: Duration = Duration::from_secs(120);

    impl Picker {
        pub(crate) async fn pick(&self) -> Result<Option<ConnectionSpec>, ApiError> {
            let guard = self.active.clone().try_lock_owned().map_err(|_| {
                ApiError::new(
                    StatusCode::CONFLICT,
                    "picker_busy",
                    "A desktop file chooser is already open.",
                )
            })?;
            if !["DISPLAY", "WAYLAND_DISPLAY"]
                .iter()
                .any(|key| env::var_os(key).is_some_and(|v| !v.is_empty()))
            {
                return Err(unavailable());
            }
            let mut stopping = self.stopping.subscribe();
            let (mut reply, result) = oneshot::channel();
            // Keep the slot until Close finishes, even when the HTTP handler is dropped.
            tokio::spawn(async move {
                let mut request = None;
                let outcome = tokio::select! {
                    biased;
                    _ = stopping.wait_for(|stopping| *stopping) => Err(unavailable()),
                    () = reply.closed() => Err(unavailable()),
                    result = timeout(INTERACTION_LIMIT, choose(&mut request)) => match result {
                        Ok(result) => result.map_err(|_| unavailable()).and_then(selection),
                        Err(_) => Err(ApiError::new(StatusCode::GATEWAY_TIMEOUT, "picker_timeout", "The desktop file chooser timed out.")),
                    },
                };
                if outcome.is_err()
                    && let Some(request) = request
                {
                    // The dedicated bus connection also disappears if the portal cannot answer.
                    let _ = timeout(
                        Duration::from_secs(1),
                        request.call::<_, _, ()>("Close", &()),
                    )
                    .await;
                }
                drop(guard);
                let _ = reply.send(outcome);
            });
            result.await.map_err(|_| unavailable())?
        }
    }

    type PortalResponse = (u32, HashMap<String, OwnedVariant>);

    async fn choose(request: &mut Option<Proxy<'static>>) -> zbus::Result<PortalResponse> {
        let bus = Connection::session().await?;
        let sender = bus
            .unique_name()
            .ok_or(zbus::Error::InvalidReply)?
            .as_str()
            .trim_start_matches(':')
            .replace('.', "_");
        let token = format!(
            "rowtrail_{:016x}",
            getrandom::u64()
                .map_err(|_| zbus::Error::Failure("No random token available".into()))?
        );
        let path = format!("{DESKTOP}/request/{sender}/{token}");
        let dbus = DBusProxy::new(&bus).await?;
        let name = WellKnownName::try_from(PORTAL)?;
        let owner = match dbus.get_name_owner(name.clone().into()).await {
            Ok(owner) => owner,
            Err(zbus::fdo::Error::NameHasNoOwner(_)) => {
                dbus.start_service_by_name(name.clone(), 0).await?;
                dbus.get_name_owner(name.clone().into()).await?
            }
            Err(error) => return Err(error.into()),
        };
        let mut lost = dbus
            .receive_name_owner_changed_with_args(&[(0, PORTAL), (1, owner.as_str())])
            .await?;
        // Cover a handoff between resolving the owner and installing the match.
        if dbus.get_name_owner(name.into()).await? != owner {
            return Err(zbus::Error::InvalidReply);
        }
        let handle = Proxy::new(&bus, owner.clone(), path, REQUEST).await?;
        // Subscribe before OpenFile so an immediate response is queued for our request.
        let mut responses = handle.receive_signal("Response").await?;
        *request = Some(handle.clone());
        let chooser = Proxy::new(
            &bus,
            owner.clone(),
            DESKTOP,
            "org.freedesktop.portal.FileChooser",
        )
        .await?;
        let options = HashMap::from([("handle_token", Variant::from(token.as_str()))]);
        let interaction = async {
            let actual: OwnedObjectPath = chooser
                .call("OpenFile", &("", "Open SQLite database", options))
                .await?;
            if actual.as_str() != handle.path().as_str() {
                *request = Some(Proxy::new(&bus, owner, actual, REQUEST).await?);
                return Err(zbus::Error::InvalidReply);
            }
            responses.next().await.ok_or(zbus::Error::InvalidReply)
        };
        let response = tokio::select! {
            biased;
            _ = lost.next() => return Err(zbus::Error::InvalidReply),
            response = interaction => response?,
        };
        let result = response.body().deserialize()?;
        *request = None;
        Ok(result)
    }

    fn selection(
        (status, mut results): PortalResponse,
    ) -> Result<Option<ConnectionSpec>, ApiError> {
        let uris = results
            .remove("uris")
            .filter(|value| value.value_signature() == Vec::<String>::SIGNATURE)
            .and_then(|value| Vec::<String>::try_from(value).ok());
        match status {
            0 => {
                let uris = uris.ok_or_else(unavailable)?;
                let [uri] = uris.as_slice() else {
                    return Err(unavailable());
                };
                ConnectionSpec::from_file_uri(uri).map(Some).map_err(|_| {
                    ApiError::new(
                        StatusCode::BAD_REQUEST,
                        "unsupported_url",
                        "Select a local file with a UTF-8 path.",
                    )
                })
            }
            1 => Ok(None),
            // GTK Escape and some backend failures both produce status 2 with an empty file list.
            2 if uris.is_some_and(|uris| uris.is_empty()) => Ok(None),
            _ => Err(unavailable()),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn files(values: Vec<&str>) -> HashMap<String, OwnedVariant> {
            HashMap::from([(
                "uris".into(),
                OwnedVariant::try_from(Variant::from(values)).unwrap(),
            )])
        }

        #[test]
        fn distinguish_selected_files_no_selection_and_invalid_responses() {
            assert!(selection((1, HashMap::new())).unwrap().is_none());
            assert!(selection((2, files(vec![]))).unwrap().is_none());
            for response in [
                (0, files(vec![])),
                (0, files(vec!["file:///a", "file:///b"])),
                (2, HashMap::new()),
                (2, files(vec!["file:///a"])),
            ] {
                assert_eq!(
                    selection(response).unwrap_err().code(),
                    "picker_unavailable"
                );
            }
            let selected = selection((0, files(vec!["file:///private/acme%2520.db"])))
                .unwrap()
                .unwrap();
            assert_eq!(selected.database(), "acme%20.db");
        }

        #[tokio::test]
        async fn active_request_refuses_a_second_caller_without_waiting() {
            let picker = Picker::default();
            let _guard = picker.active.lock().await;
            assert_eq!(picker.pick().await.unwrap_err().code(), "picker_busy");
        }
    }
}
