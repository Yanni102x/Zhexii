import appPackage from '../../package.json' with { type: 'json' };

/** 设置页与更新检查使用同一版本，发布时只需更新项目清单。 */
export const APP_VERSION = appPackage.version;
