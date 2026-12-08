declare const __APP_VERSION__: string | undefined;
declare const __APP_COMMIT__: string | undefined;
declare const __APP_BUILD_DATE__: string | undefined;

export interface AppReleaseInfo {
  version: string;
  commit: string;
  buildDate: string;
  label: string;
  publishSummary: string;
}

const version = typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__ ? __APP_VERSION__ : '2.2.0';
const commit = typeof __APP_COMMIT__ !== 'undefined' && __APP_COMMIT__ ? __APP_COMMIT__ : 'local';
const buildDate = typeof __APP_BUILD_DATE__ !== 'undefined' && __APP_BUILD_DATE__ ? __APP_BUILD_DATE__ : '';

export const APP_RELEASE_INFO: AppReleaseInfo = {
  version,
  commit,
  buildDate,
  label: `Refrimaq Connect v${version}`,
  publishSummary: buildDate ? `Pub: ${commit} · ${buildDate}` : `Pub: ${commit}`,
};
