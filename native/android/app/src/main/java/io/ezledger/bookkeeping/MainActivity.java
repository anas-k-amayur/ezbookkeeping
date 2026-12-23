package io.ezledger.bookkeeping;

import android.os.Bundle;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle state) {
        registerPlugin(LedgerFilePlugin.class);
        registerPlugin(LedgerConnectionPlugin.class);
        registerPlugin(LedgerMapPlugin.class);
        super.onCreate(state);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (getBridge() != null && getBridge().getWebView() != null) {
                    getBridge().getWebView().evaluateJavascript(
                        "document.dispatchEvent(new Event('ledger-system-back'))", null);
                }
            }
        });
    }

    @Override
    public void onResume() {
        super.onResume();
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().evaluateJavascript("document.dispatchEvent(new Event('resume'))", null);
        }
    }
}
