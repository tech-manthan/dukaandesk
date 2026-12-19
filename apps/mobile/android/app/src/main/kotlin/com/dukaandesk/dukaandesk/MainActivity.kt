package com.dukaandesk.dukaandesk

import android.os.Build
import android.os.Bundle
import io.flutter.embedding.android.FlutterActivity

class MainActivity : FlutterActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Keep customer names and amounts out of the Recents thumbnail (Android 13+).
        // Not FLAG_SECURE: shop owners screenshot a khata or a due on purpose to send it.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            setRecentsScreenshotEnabled(false)
        }
    }
}
