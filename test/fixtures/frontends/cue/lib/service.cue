package lib

// One native service. The name fills the run-time references.
#Service: {
	#name: string
	run:   "native"
	argv: ["node", "serve.js", "${services.\(#name).hostPort}", "${inputs.greeting}"]
	cwd: "."
	endpoint: port: "auto"
	probe: {kind: "http", url: "${services.\(#name).origin}/ready"}
	workload: {}
	needs?: [...string]
}
