package zone.qoder.daydiff;

import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle state) {
        registerPlugin(DayDiffPlugin.class);
        super.onCreate(state);
        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, false);
        View content = findViewById(android.R.id.content);
        // One owner for bars, cutouts and keyboard. IME and navigation overlap.
        ViewCompat.setOnApplyWindowInsetsListener(content, (view, insets) -> {
            Insets edges = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            view.setPadding(edges.left, edges.top, edges.right, edges.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(content);
        paintBars(getPreferences(MODE_PRIVATE).getBoolean("dark", false));
    }

    void paintBars(boolean dark) {
        getPreferences(MODE_PRIVATE).edit().putBoolean("dark", dark).apply();
        Window window = getWindow();
        int color = Color.parseColor(dark ? "#161C18" : "#EDF2EA");
        findViewById(android.R.id.content).setBackgroundColor(color);
        if (Build.VERSION.SDK_INT < 35) {
            window.setStatusBarColor(color);
            window.setNavigationBarColor(Build.VERSION.SDK_INT < 26 ? Color.BLACK : color);
        }
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(!dark);
        bars.setAppearanceLightNavigationBars(!dark);
    }
}
