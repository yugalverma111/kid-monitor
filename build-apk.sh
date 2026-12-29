#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH"

echo "Building KidMonitor debug APK..."
cd "$ROOT_DIR/kid-app"
# Pass optional Gradle flags such as: ./build-apk.sh -PSERVER_URL=https://your-app.onrender.com
./gradlew assembleDebug "$@"

echo "Done! Check ~/Desktop/android apk/ for the latest APK."
