import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["__tests__/**/*.test.ts"],
		// A Pi session exports PI_CACHE_RETENTION=long, which adds ttl "1h" to every cache breakpoint the tests compare.
		env: { PI_CACHE_RETENTION: "" },
	},
});
