import { isNative, native } from '../native/native';

/**
 * This phone's FCM token, read once at boot and sent with every signaling join. The server uses it to
 * wake the phone with a push when the app is closed. Empty on the web and where FCM is unavailable.
 */
let token = '';

export function currentPushToken(): string {
  return token;
}

export async function loadPushToken(): Promise<void> {
  if (!isNative) return;
  token = await native.pushToken().catch(() => '');
}
