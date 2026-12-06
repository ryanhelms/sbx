package sandbox

import "orchard.test/sandbox/lib"

apiVersion: "sandbox/v1alpha1"
source: kind: "overlay"
inputs: greeting: {type: "string", default: "hello"}
services: {
	press: lib.#Service & {#name: "press"}
	scale: lib.#Service & {#name: "scale", needs: ["press"]}
}
