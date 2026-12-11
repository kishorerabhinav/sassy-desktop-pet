#!/bin/zsh
# Builds Sassy.app into ./build (no Xcode needed, just the Command Line Tools).
set -e
cd "${0:A:h}"
APP=build/Sassy.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
swiftc -O -swift-version 5 -o "$APP/Contents/MacOS/Sassy" src/main.swift src/hub.swift -lsqlite3 \
  -framework AppKit -framework WebKit -framework Carbon -framework UserNotifications
cp web/pet.html web/chat.html "$APP/Contents/Resources/"
[ -d web/img ] && cp -R web/img "$APP/Contents/Resources/img"
cp -R web/vendor "$APP/Contents/Resources/vendor"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Sassy</string>
  <key>CFBundleDisplayName</key><string>Sassy</string>
  <key>CFBundleIdentifier</key><string>com.abkr.sassy-pet</string>
  <key>CFBundleExecutable</key><string>Sassy</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppleEventsUsageDescription</key><string>Sassy opens Terminal to continue a conversation there.</string>
</dict></plist>
PLIST
# Sign with Sassy's own local certificate (signing/), so macOS privacy permissions
# (Full Disk Access, Automation…) survive rebuilds. Falls back to ad-hoc if it's missing.
KC="$PWD/signing/sassy-signing.keychain-db"
if [ -f "$KC" ] && security unlock-keychain -p "$(cat signing/.keychain-password)" "$KC" 2>/dev/null \
   && codesign --force --sign "Sassy Local Signing" "$APP" >/dev/null 2>&1; then
  echo "Signed with Sassy Local Signing"
else
  codesign --force --sign - "$APP" >/dev/null 2>&1 || true
  echo "Signed ad-hoc (privacy permissions may reset after this build)"
fi
# Install to ~/Applications (the login item launches it from there) and relaunch.
pkill -f "Sassy.app/Contents/MacOS/Sassy" 2>/dev/null || true
sleep 1
rm -rf ~/Applications/Sassy.app
mkdir -p ~/Applications
mv "$APP" ~/Applications/Sassy.app
open ~/Applications/Sassy.app
echo "Installed ~/Applications/Sassy.app"
