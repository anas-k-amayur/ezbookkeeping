//go:build android

package main

/*
#include <jni.h>

static jsize byteCount(JNIEnv *env, jbyteArray request) {
	return (*env)->GetArrayLength(env, request);
}
static void readBytes(JNIEnv *env, jbyteArray request, jsize length, jbyte *buffer) {
	(*env)->GetByteArrayRegion(env, request, 0, length, buffer);
}
static jbyteArray makeBytes(JNIEnv *env, jsize length, const jbyte *buffer) {
	jbyteArray result = (*env)->NewByteArray(env, length);
	if (result != NULL) (*env)->SetByteArrayRegion(env, result, 0, length, buffer);
	return result;
}
*/
import "C"

import (
	"unsafe"

	"github.com/mayswind/ezbookkeeping/cmd"
)

//export Java_io_ezledger_bookkeeping_LedgerEngine_execute
func Java_io_ezledger_bookkeeping_LedgerEngine_execute(env *C.JNIEnv, _ C.jclass, request C.jbyteArray) C.jbyteArray {
	length := C.byteCount(env, request)
	if length < 1 || length > 32<<20 {
		failure := []byte(`{"error":"The local ledger request is too large or empty."}`)
		return C.makeBytes(env, C.jsize(len(failure)), (*C.jbyte)(unsafe.Pointer(&failure[0])))
	}
	input := make([]byte, length)
	C.readBytes(env, request, length, (*C.jbyte)(unsafe.Pointer(&input[0])))
	output := cmd.ExecuteLedger(input)
	return C.makeBytes(env, C.jsize(len(output)), (*C.jbyte)(unsafe.Pointer(&output[0])))
}

func main() {}
