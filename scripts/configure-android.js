const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const androidDir = path.join(root, 'android');
const appDir = path.join(androidDir, 'app');
const resDir = path.join(appDir, 'src', 'main', 'res');
const javaPkgDir = path.join(appDir, 'src', 'main', 'java', 'com', 'kulalend', 'os');

if (!fs.existsSync(androidDir)) {
  console.error('Error: android/ directory not found. Run `npx cap add android` first.');
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const versionName = pkg.version || '2.3.0';
const [maj = 2, min = 3, pat = 0] = versionName.split('.').map(n => parseInt(n, 10) || 0);
const runNum = parseInt(process.env.GITHUB_RUN_NUMBER || '0', 10) || 0;
const versionCode = maj * 10000 + min * 100 + pat + runNum;

// 1. Patch android/app/build.gradle with versionCode, versionName & optional release signing
const appGradlePath = path.join(appDir, 'build.gradle');
let gradleContent = fs.readFileSync(appGradlePath, 'utf8');
gradleContent = gradleContent
  .replace(/versionCode\s+\d+/, `versionCode ${versionCode}`)
  .replace(/versionName\s+"[^"]*"/, `versionName "${versionName}"`);

if (!gradleContent.includes('signingConfigs')) {
  const signingBlock = `    signingConfigs {
        release {
            if (System.getenv("ANDROID_KEYSTORE_PATH") != null) {
                storeFile file(System.getenv("ANDROID_KEYSTORE_PATH"))
                storePassword System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias System.getenv("ANDROID_KEY_ALIAS")
                keyPassword System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }
    buildTypes {
        release {
            if (System.getenv("ANDROID_KEYSTORE_PATH") != null) {
                signingConfig signingConfigs.release
            }`;
  gradleContent = gradleContent.replace(/    buildTypes \{\s*release \{/, signingBlock);
}
fs.writeFileSync(appGradlePath, gradleContent, 'utf8');

// 2. Apply KulaLend OS launcher icons & adaptive icon safe-zone foreground
const icon192 = path.join(root, 'icons', 'icon-192.png');
const icon512 = path.join(root, 'icons', 'icon-512.png');
const iconFg = fs.existsSync(path.join(root, 'icons', 'icon-foreground.png'))
  ? path.join(root, 'icons', 'icon-foreground.png')
  : icon512;

const mipmaps = [
  { dir: 'mipmap-mdpi', legacy: icon192 },
  { dir: 'mipmap-hdpi', legacy: icon192 },
  { dir: 'mipmap-xhdpi', legacy: icon192 },
  { dir: 'mipmap-xxhdpi', legacy: icon512 },
  { dir: 'mipmap-xxxhdpi', legacy: icon512 }
];

for (const { dir, legacy } of mipmaps) {
  const targetDir = path.join(resDir, dir);
  if (fs.existsSync(targetDir)) {
    fs.copyFileSync(legacy, path.join(targetDir, 'ic_launcher.png'));
    fs.copyFileSync(legacy, path.join(targetDir, 'ic_launcher_round.png'));
    fs.copyFileSync(iconFg, path.join(targetDir, 'ic_launcher_foreground.png'));
  }
}

// Remove unused default Capacitor vector icon files
for (const rel of [
  path.join('drawable', 'ic_launcher_background.xml'),
  path.join('drawable-v24', 'ic_launcher_foreground.xml')
]) {
  const p = path.join(resDir, rel);
  if (fs.existsSync(p)) fs.rmSync(p, { force: true });
}

// 3. Replace default white Capacitor splash screen with dark navy KulaLend OS splash
for (const entry of fs.readdirSync(resDir)) {
  if (entry.startsWith('drawable')) {
    const oldSplash = path.join(resDir, entry, 'splash.png');
    if (fs.existsSync(oldSplash)) {
      fs.rmSync(oldSplash, { force: true });
    }
  }
}

const splashLogoSrc = fs.existsSync(path.join(root, 'icons', 'splash-logo.png'))
  ? path.join(root, 'icons', 'splash-logo.png')
  : icon192;
const drawableXhdpi = path.join(resDir, 'drawable-xhdpi');
fs.mkdirSync(drawableXhdpi, { recursive: true });
fs.copyFileSync(splashLogoSrc, path.join(drawableXhdpi, 'splash_logo.png'));

const drawableDir = path.join(resDir, 'drawable');
fs.mkdirSync(drawableDir, { recursive: true });
fs.writeFileSync(
  path.join(drawableDir, 'splash.xml'),
  `<?xml version="1.0" encoding="utf-8"?>
<layer-list xmlns:android="http://schemas.android.com/apk/res/android">
    <item android:drawable="@color/ic_launcher_background" />
    <item>
        <bitmap
            android:gravity="center"
            android:src="@drawable/splash_logo" />
    </item>
</layer-list>
`,
  'utf8'
);

// 4. Brand colors & dark status/navigation bar theme (#0b1120 navy + #059669 emerald)
const valuesDir = path.join(resDir, 'values');
fs.mkdirSync(valuesDir, { recursive: true });

fs.writeFileSync(
  path.join(valuesDir, 'ic_launcher_background.xml'),
  `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">#0B1120</color>
</resources>
`,
  'utf8'
);

fs.writeFileSync(
  path.join(valuesDir, 'colors.xml'),
  `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="colorPrimary">#0B1120</color>
    <color name="colorPrimaryDark">#0B1120</color>
    <color name="colorAccent">#059669</color>
</resources>
`,
  'utf8'
);

fs.writeFileSync(
  path.join(valuesDir, 'styles.xml'),
  `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="AppTheme" parent="Theme.AppCompat.Light.DarkActionBar">
        <item name="colorPrimary">@color/colorPrimary</item>
        <item name="colorPrimaryDark">@color/colorPrimaryDark</item>
        <item name="colorAccent">@color/colorAccent</item>
        <item name="android:statusBarColor">@color/colorPrimaryDark</item>
        <item name="android:navigationBarColor">@color/colorPrimaryDark</item>
    </style>

    <style name="AppTheme.NoActionBar" parent="Theme.AppCompat.DayNight.NoActionBar">
        <item name="windowActionBar">false</item>
        <item name="windowNoTitle">true</item>
        <item name="android:background">@null</item>
        <item name="android:statusBarColor">@color/colorPrimaryDark</item>
        <item name="android:navigationBarColor">@color/colorPrimaryDark</item>
    </style>

    <style name="AppTheme.NoActionBarLaunch" parent="Theme.SplashScreen">
        <item name="android:background">@drawable/splash</item>
        <item name="windowSplashScreenBackground">@color/ic_launcher_background</item>
        <item name="postSplashScreenTheme">@style/AppTheme.NoActionBar</item>
    </style>
</resources>
`,
  'utf8'
);

// 5. Native Capacitor plugin for file exports (CSV/JSON/SQL/TXT -> Android Downloads) & Back navigation
fs.mkdirSync(javaPkgDir, { recursive: true });

fs.writeFileSync(
  path.join(javaPkgDir, 'KulaNativePlugin.java'),
  `package com.kulalend.os;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.widget.Toast;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

@CapacitorPlugin(name = "KulaNative")
public class KulaNativePlugin extends Plugin {

    @PluginMethod
    public void saveFile(PluginCall call) {
        String rawName = call.getString("filename", "kulalend-export.txt");
        String content = call.getString("content", "");
        String rawMime = call.getString("mimeType", "text/plain");

        if (rawName == null || rawName.trim().isEmpty()) {
            rawName = "kulalend-export.txt";
        }
        final String safeName = rawName.replaceAll("[^a-zA-Z0-9._-]", "_");
        final String safeMime = (rawMime == null || rawMime.trim().isEmpty())
            ? "text/plain"
            : rawMime.split(";")[0].trim();
        final byte[] bytes = (content != null ? content : "").getBytes(StandardCharsets.UTF_8);

        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity unavailable");
            return;
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
                values.put(MediaStore.MediaColumns.MIME_TYPE, safeMime);
                values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);

                Uri uri = activity.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri != null) {
                    try (OutputStream out = activity.getContentResolver().openOutputStream(uri)) {
                        if (out != null) {
                            out.write(bytes);
                            out.flush();
                        }
                    }
                    activity.runOnUiThread(() ->
                        Toast.makeText(activity, "Saved to Downloads: " + safeName, Toast.LENGTH_SHORT).show()
                    );
                    JSObject ret = new JSObject();
                    ret.put("saved", true);
                    ret.put("filename", safeName);
                    call.resolve(ret);
                    return;
                }
            }

            File exportFile = new File(activity.getCacheDir(), safeName);
            try (FileOutputStream fos = new FileOutputStream(exportFile)) {
                fos.write(bytes);
                fos.flush();
            }
            Uri contentUri = FileProvider.getUriForFile(
                activity,
                activity.getPackageName() + ".fileprovider",
                exportFile
            );
            Intent shareIntent = new Intent(Intent.ACTION_SEND);
            shareIntent.setType(safeMime);
            shareIntent.putExtra(Intent.EXTRA_STREAM, contentUri);
            shareIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            activity.runOnUiThread(() ->
                activity.startActivity(Intent.createChooser(shareIntent, "Save " + safeName))
            );
            JSObject ret = new JSObject();
            ret.put("saved", true);
            ret.put("filename", safeName);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Export failed: " + e.getMessage(), e);
        }
    }
}
`,
  'utf8'
);

fs.writeFileSync(
  path.join(javaPkgDir, 'MainActivity.java'),
  `package com.kulalend.os;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(KulaNativePlugin.class);
        super.onCreate(savedInstanceState);

        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView webView = this.bridge.getWebView();
            webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
                if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                        startActivity(intent);
                    } catch (Exception ignored) {}
                }
            });
        }

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (bridge == null || bridge.getWebView() == null) {
                    moveTaskToBack(true);
                    return;
                }
                WebView webView = bridge.getWebView();
                webView.evaluateJavascript(
                    "(function(){ try { return (window.__kulaHandleBack && window.__kulaHandleBack()) ? 'handled' : 'exit'; } catch(e) { return 'exit'; } })()",
                    result -> {
                        if (result == null || !result.contains("handled")) {
                            if (webView.canGoBack()) {
                                webView.goBack();
                            } else {
                                moveTaskToBack(true);
                            }
                        }
                    }
                );
            }
        });
    }
}
`,
  'utf8'
);

console.log(`Configured Android project: v${versionName} (versionCode ${versionCode}), branding, splash, and KulaNativePlugin.`);
