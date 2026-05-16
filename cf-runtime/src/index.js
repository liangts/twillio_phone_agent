import { Container, getContainer } from "@cloudflare/containers";

const CONTAINER_ID = "phone-agent-runtime-v2";
const DEFAULT_PORT = "3000";

const PASSTHROUGH_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_WEBHOOK_SECRET",
  "OPENAI_MODEL",
  "OPENAI_VOICE",
  "PROMPT_PATH",
  "WELCOME_MESSAGE",
  "PORT",
  "WS_CONNECT_DELAY_MS",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "HUMAN_AGENT_NUMBER",
  "TWILIO_HUMAN_LABEL",
  "TWILIO_OUTBOUND_FROM",
  "OPENAI_SIP_URI",
  "TWILIO_OUTBOUND_STATUS_CALLBACK_URL",
  "DISCORD_WEBHOOK_URL",
  "INPUT_TRANSCRIPTION_MODEL",
  "INPUT_TRANSCRIPTION_LANGUAGE",
  "OPENAI_INPUT_NOISE_REDUCTION",
  "OPENAI_TURN_DETECTION_THRESHOLD",
  "OPENAI_TURN_DETECTION_PREFIX_PADDING_MS",
  "OPENAI_TURN_DETECTION_SILENCE_DURATION_MS",
  "OPENAI_TURN_DETECTION_INTERRUPT_RESPONSE",
  "OPENAI_TURN_DETECTION_CREATE_RESPONSE",
  "CF_INGEST_BASE_URL",
  "CF_INGEST_TOKEN",
  "CONTROL_API_TOKEN"
];

function buildContainerEnv(env) {
  const values = {
    PORT: DEFAULT_PORT
  };

  for (const key of PASSTHROUGH_KEYS) {
    const value = env?.[key];
    if (value !== undefined && value !== null && value !== "") {
      values[key] = String(value);
    }
  }

  values.PORT = String(values.PORT || DEFAULT_PORT);
  return values;
}

export class PhoneAgentRuntime extends Container {
  defaultPort = 3000;
  sleepAfter = "2h";
  envVars = {};

  constructor(ctx, env) {
    super(ctx, env);
    this.envVars = buildContainerEnv(env);
  }

  onStart() {
    console.log("Phone agent container started");
  }

  onStop(stopParams) {
    console.log("Phone agent container stopped", stopParams);
  }

  onError(error) {
    console.error("Phone agent container error", error);
    throw error;
  }
}

export default {
  async fetch(request, env) {
    const runtime = getContainer(env.PHONE_AGENT_RUNTIME, CONTAINER_ID);
    return runtime.fetch(request);
  }
};
