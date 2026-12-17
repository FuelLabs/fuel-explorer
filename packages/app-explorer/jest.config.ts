import type { Config } from '@fuels/jest/config';
import { config as baseConfig } from '@fuels/jest/config';

const config: Config = {
  ...baseConfig,
  rootDir: __dirname,
  // A JSON import is undefined here: this package is "type": "module".
  displayName: 'app-explorer',
  roots: ['<rootDir>'],
  setupFilesAfterEnv: [require.resolve('@fuels/jest/setup')],
};

export default config;
