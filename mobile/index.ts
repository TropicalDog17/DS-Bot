import './src/polyfills';
import { registerRootComponent } from 'expo';
import { AppRegistry, Platform } from 'react-native';

import App from './App';

// PhoneLinkService owns the task lifetime so React Native runs link timers while paused.
if (Platform.OS === 'android') {
  AppRegistry.registerHeadlessTask('DSBotPhoneLink', () => () => new Promise<void>(() => {}));
}

registerRootComponent(App);
