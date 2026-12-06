// Fake Vertex AI env for tests. The key is a placeholder; the SDK is mocked and never reads it.
export const SA = { type: "service_account", client_email: "t@test-project.iam.gserviceaccount.com", private_key: "not-a-real-key" };

export function setVertexEnv() {
  process.env.GOOGLE_CLOUD_PROJECT = "test-project";
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify(SA);
}

export function clearVertexEnv() {
  delete process.env.GOOGLE_CLOUD_PROJECT;
  delete process.env.GOOGLE_CLOUD_LOCATION;
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
}
