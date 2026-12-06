// Three Redis containers from one definition. `sbx config render --tree cue` prints the JSON.
package sandbox

#Cache: {
	#memory: string | *"64m"
	run:     "container"
	workload: image: "redis:7"
	endpoint: port:  6379
	probe: {kind: "argv", argv: ["redis-cli", "ping"]}
	engineOptions: docker: memory: #memory
}

apiVersion: "sandbox/v1alpha1"
source: kind: "overlay"
services: {
	sessions: #Cache
	queue:    #Cache & {#memory: "256m"}
	limits:   #Cache
}
