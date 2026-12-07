package io.ezledger.bookkeeping;

final class LedgerEngine {
    static {
        System.loadLibrary("ledger_engine");
    }

    private LedgerEngine() {}

    static native byte[] execute(byte[] request);
}
