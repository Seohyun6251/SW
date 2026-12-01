# Study Scheduler Android app

This Android app opens the deployed Study Scheduler website in a native Android WebView. An internet connection is required, and sign-in and schedule data continue to use the existing server.

## Build a debug APK

1. Install a JDK, Android SDK Platform 36, and Android SDK Build-Tools 36.0.0.
2. Set `ANDROID_HOME` to the Android SDK directory.
3. From this directory, run `npm install` and `npx cap sync android`.
4. In `android`, run `gradlew.bat assembleDebug`.
5. Find the APK at `android/app/build/outputs/apk/debug/app-debug.apk`.

The hosted website address is configured in `capacitor.config.json`.
