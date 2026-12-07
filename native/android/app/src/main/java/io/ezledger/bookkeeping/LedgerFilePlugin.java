package io.ezledger.bookkeeping;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;

@CapacitorPlugin(name = "LedgerFile")
public class LedgerFilePlugin extends Plugin {
    private static final long MAX_RECEIPT_SOURCE_BYTES = 20L * 1024 * 1024;
    private File capturedReceipt;

    @Override
    public void load() {
        File[] previousCaptures = receiptCacheDirectory().listFiles((directory, name) ->
            name.startsWith("receipt-") && name.endsWith(".jpg"));
        if (previousCaptures != null) {
            for (File capture : previousCaptures) {
                capture.delete();
            }
        }
    }

    @PluginMethod
    public void takeReceiptPhoto(PluginCall call) {
        if (capturedReceipt != null) {
            call.reject("A camera capture is already in progress.");
            return;
        }

        try {
            File directory = receiptCacheDirectory();
            if (!directory.isDirectory() && !directory.mkdirs()) {
                throw new IOException("Could not create receipt cache.");
            }
            capturedReceipt = File.createTempFile("receipt-", ".jpg", directory);
            Uri output = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", capturedReceipt);
            Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                .putExtra(MediaStore.EXTRA_OUTPUT, output)
                .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(call, camera, "onReceiptPhotoTaken");
        } catch (ActivityNotFoundException error) {
            discardReceiptCapture();
            call.reject("No camera app is available. Choose a receipt photo instead.");
        } catch (IOException | RuntimeException error) {
            discardReceiptCapture();
            call.reject("Could not open the camera for this receipt.");
        }
    }

    @ActivityCallback
    private void onReceiptPhotoTaken(PluginCall call, ActivityResult result) {
        if (call == null || capturedReceipt == null || result.getResultCode() != Activity.RESULT_OK) {
            discardReceiptCapture();
            if (call != null) {
                call.resolve();
            }
            return;
        }

        long size = capturedReceipt.length();
        if (size <= 0 || size > MAX_RECEIPT_SOURCE_BYTES) {
            discardReceiptCapture();
            call.reject(size <= 0 ? "The camera did not return a receipt photo." : "Choose a receipt photo no larger than 20 MiB.");
            return;
        }

        JSObject response = new JSObject();
        response.put("url", getBridge().getLocalUrl() + Bridge.CAPACITOR_FILE_START + Uri.fromFile(capturedReceipt).getEncodedPath());
        call.resolve(response);
    }

    @PluginMethod
    public void releaseReceiptPhoto(PluginCall call) {
        discardReceiptCapture();
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        discardReceiptCapture();
    }

    private File receiptCacheDirectory() {
        return new File(getContext().getCacheDir(), "receipt-captures");
    }

    private void discardReceiptCapture() {
        if (capturedReceipt != null) {
            capturedReceipt.delete();
            capturedReceipt = null;
        }
    }

    @PluginMethod
    public void save(PluginCall call) {
        String name = call.getString("name");
        String mime = call.getString("mime", "application/octet-stream");
        if (name == null || name.isEmpty() || call.getString("base64") == null) {
            call.reject("The exported file is missing.");
            return;
        }

        Intent chooseFile = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime)
            .putExtra(Intent.EXTRA_TITLE, name);
        try {
            startActivityForResult(call, chooseFile, "onFileChosen");
        } catch (ActivityNotFoundException error) {
            call.reject("No Android app can choose where to save this file.", error);
        }
    }

    @ActivityCallback
    private void onFileChosen(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            call.resolve();
            return;
        }

        Uri destination = data.getData();
        getBridge().execute(() -> writeExport(call, destination));
    }

    private void writeExport(PluginCall call, Uri destination) {
        try (OutputStream stream = getContext().getContentResolver().openOutputStream(destination, "wt")) {
            if (stream == null) {
                throw new IOException("The selected Android document is unavailable.");
            }
            stream.write(Base64.decode(call.getString("base64"), Base64.DEFAULT));
        } catch (IOException | RuntimeException error) {
            call.reject("Could not save the exported file.", error);
            return;
        }
        call.resolve();
    }
}
