// The hosts and default client IDs each build environment uses; read by scripts/build.mjs and scripts/publish-preflight.mjs.
export const HOSTS = {
  production: { api: "api.derivws.com", auth: "auth.deriv.com" },
  staging: { api: "staging-api.derivws.com", auth: "staging-auth.deriv.com" },
};

// production: undefined on purpose: the release build gets the official client ID from DERIV_CLI_CLIENT_ID.
export const DEFAULT_CLIENT_IDS = { production: undefined, staging: "350aPN3lr3Pxvjyk5IStI" };
