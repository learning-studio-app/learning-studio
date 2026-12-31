use std::env;
use zed_extension_api::{self as zed, settings::ContextServerSettings, Command, ContextServerId, Project, Result};

const CONTEXT_SERVER_ID: &str = "learning-studio";

struct LearningStudioExtension;

impl zed::Extension for LearningStudioExtension {
    fn new() -> Self {
        Self
    }

    fn context_server_command(
        &mut self,
        context_server_id: &ContextServerId,
        project: &Project,
    ) -> Result<Command> {
        if context_server_id.as_ref() != CONTEXT_SERVER_ID {
            return Err(format!("unknown context server: {context_server_id}"));
        }

        let settings = ContextServerSettings::for_project(CONTEXT_SERVER_ID, project)
            .ok()
            .and_then(|s| s.settings);

        let get_str = |key: &str| -> Option<String> {
            settings
                .as_ref()
                .and_then(|v| v.get(key))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };

        let command = match get_str("node_path") {
            Some(path) => path,
            None => zed::node_binary_path()?,
        };

        let server_path = match get_str("server_path") {
            Some(path) => path,
            None => {
                let default_path = env::current_dir()
                    .map_err(|e| format!("failed to resolve extension directory: {e}"))?
                    .join("mcp")
                    .join("server.mjs");
                if !default_path.is_file() {
                    return Err(format!(
                        "Learning Studio MCP server not found at {}. Configure `context_servers.{CONTEXT_SERVER_ID}.settings.server_path` to the absolute path of `mcp/server.mjs`.",
                        default_path.display()
                    ));
                }
                default_path.to_string_lossy().into_owned()
            }
        };

        let mut args = vec![server_path];
        let mut env_vars = Vec::new();

        if let Some(data_dir) = get_str("data_dir") {
            args.push(format!("--data-dir={data_dir}"));
            env_vars.push(("LEARNING_STUDIO_DATA_DIR".to_string(), data_dir));
        }

        if let Some(engine_dir) = get_str("engine_dir") {
            env_vars.push(("LEARNING_STUDIO_ENGINE_DIR".to_string(), engine_dir));
        }

        Ok(Command {
            command,
            args,
            env: env_vars,
        })
    }
}

zed::register_extension!(LearningStudioExtension);
