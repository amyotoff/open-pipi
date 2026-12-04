const { version, releaseName }: { version: string; releaseName: string } = require('../../package.json');

export { releaseName };

export function appVersion(): string {
    return process.env.npm_package_version || version;
}
