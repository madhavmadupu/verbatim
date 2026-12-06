// Fake Vertex AI env for tests. The key is a placeholder; the SDK is mocked and never reads it.
export const SA = { type: "service_account", client_email: "t@test-project.iam.gserviceaccount.com", private_key: "not-a-real-key" };

export function setVertexEnv() {
  process.env.GOOGLE_CLOUD_PROJECT = "test-project";
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify(SA);
}

export const API_KEY = "test-vertex-api-key";

export function setApiKeyEnv() {
  process.env.GOOGLE_CLOUD_PROJECT = "test-project";
  process.env.GEMINI_API_KEY = API_KEY;
}

export const OIDC_ENV = {
  GCP_PROJECT_NUMBER: "123456789012",
  GCP_WORKLOAD_IDENTITY_POOL_ID: "vercel",
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "vercel-production",
  GCP_SERVICE_ACCOUNT_EMAIL: "sa@test-project.iam.gserviceaccount.com",
};

export function setOidcEnv() {
  process.env.GOOGLE_CLOUD_PROJECT = "test-project";
  Object.assign(process.env, OIDC_ENV);
}

export function clearVertexEnv() {
  for (const k of Object.keys(OIDC_ENV)) delete process.env[k];
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.GOOGLE_CLOUD_LOCATION;
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
}
