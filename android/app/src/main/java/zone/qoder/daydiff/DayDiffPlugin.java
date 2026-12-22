package zone.qoder.daydiff;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.*;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

@CapacitorPlugin(name = "DayDiff")
public class DayDiffPlugin extends Plugin {
    @PluginMethod public void theme(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            ((MainActivity)getActivity()).paintBars(call.getBoolean("dark", false));
            call.resolve();
        });
    }

    @PluginMethod public void save(PluginCall call) {
        String name = call.getString("filename", "");
        if (name.isEmpty() || name.contains("/") || name.contains("\\") || call.getString("data") == null) {
            call.reject("文件名或内容无效");
            return;
        }
        String type = call.getString("mime", "application/octet-stream");
        if (!call.getBoolean("downloads", false) || Build.VERSION.SDK_INT < 29) {
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE).setType(type).putExtra(Intent.EXTRA_TITLE, name);
            try { startActivityForResult(call, intent, "selected"); }
            catch (Exception e) { call.reject("无法打开系统文件选择器", e); }
            return;
        }
        ContentResolver resolver = getContext().getContentResolver();
        Uri uri = null;
        try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            values.put(MediaStore.MediaColumns.MIME_TYPE, type);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/DayDiff");
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            // Always insert a new row. Never open another installation's file by path.
            uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IOException();
            write(call, uri);
            values.clear();
            values.put(MediaStore.MediaColumns.IS_PENDING, 0);
            if (resolver.update(uri, values, null, null) != 1) throw new IOException();
            call.resolve(new JSObject().put("location", "下载/DayDiff"));
        } catch (Exception e) {
            if (uri != null) {
                try { resolver.delete(uri, null, null); } catch (Exception ignored) {}
            }
            call.reject("无法写入下载目录，请尝试另存为或检查可用空间", e);
        }
    }

    @ActivityCallback private void selected(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent intent = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || intent == null || intent.getData() == null) {
            call.resolve(new JSObject().put("cancelled", true));
            return;
        }
        Uri uri = intent.getData();
        getBridge().execute(() -> {
            try {
                write(call, uri);
                call.resolve(new JSObject().put("location", "所选位置"));
            } catch (Exception e) { call.reject("写入失败，请检查目录权限和可用空间", e); }
        });
    }

    private void write(PluginCall call, Uri uri) throws IOException {
        if (!"content".equals(uri.getScheme())) throw new IOException();
        String data = call.getString("data");
        byte[] bytes = call.getBoolean("binary", false)
            ? Base64.decode(data, Base64.DEFAULT) : data.getBytes(StandardCharsets.UTF_8);
        try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, "wt")) {
            if (out == null) throw new IOException();
            out.write(bytes);
        }
    }
}
