package io.ezledger.bookkeeping;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.math.BigDecimal;

@CapacitorPlugin(name = "LedgerMap")
public class LedgerMapPlugin extends Plugin {
    @PluginMethod
    public void open(PluginCall call) {
        Double latitude = call.getDouble("latitude");
        Double longitude = call.getDouble("longitude");
        if (!isValidCoordinate(latitude, 90) || !isValidCoordinate(longitude, 180)) {
            call.reject("Invalid geographic location.");
            return;
        }

        String coordinates = BigDecimal.valueOf(latitude).stripTrailingZeros().toPlainString() + ","
            + BigDecimal.valueOf(longitude).stripTrailingZeros().toPlainString();
        Uri map = Uri.parse("geo:0,0?q=" + Uri.encode(coordinates));
        Uri googleMaps = Uri.parse("https://www.google.com/maps/search/").buildUpon()
            .appendQueryParameter("api", "1")
            .appendQueryParameter("query", coordinates)
            .build();

        getActivity().runOnUiThread(() -> {
            try {
                try {
                    getActivity().startActivity(new Intent(Intent.ACTION_VIEW, map));
                } catch (ActivityNotFoundException error) {
                    getActivity().startActivity(new Intent(Intent.ACTION_VIEW, googleMaps));
                }
                call.resolve();
            } catch (ActivityNotFoundException | SecurityException error) {
                call.reject("Could not open the map.", error);
            }
        });
    }

    private static boolean isValidCoordinate(Double value, int limit) {
        return value != null && Double.isFinite(value) && Math.abs(value) <= limit;
    }
}
