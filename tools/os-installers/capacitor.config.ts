import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'org.cutefame.nearcade',
  appName: 'Nearcade',
  webDir: '../../dist-android',
  server: {
    androidScheme: 'http',
    allowNavigation: ['*']
  }
};

export default config;
