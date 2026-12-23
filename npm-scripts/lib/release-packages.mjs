import multiSemanticRelease from "@anolilab/multi-semantic-release";

// semantic-release pushes a version's tag before it publishes to npm, so a
// publish that breaks off leaves a tag npm never got, and dependents that still
// pin the siblings from before. No commit shows either, and a run that dies
// records nothing, so npm is asked what it has. A new version takes up to three
// minutes to appear there; a run that looks too early releases the package once
// more, and the set stays consistent.
const repairBrokenPublish = () => {
	// Siblings are analyzed before the packages that depend on them.
	const lastVersions = new Map();
	const isCurrent = ([name, version]) =>
		(lastVersions.get(name) ?? version) === version;

	return {
		analyzeCommits: async (_config, { lastRelease, logger }) => {
			const { gitTag, version } = lastRelease;
			if (!version) return null;
			const name = gitTag.slice(0, -`@${version}`.length);
			lastVersions.set(name, version);

			// The version's own document: npm caches the package's version list
			// for five minutes.
			const url = `https://registry.npmjs.org/${name}/${version}`;
			const response = await fetch(url);
			if (!response.ok && response.status !== 404)
				throw new Error(`${url} answered ${response.status}`);
			if (response.ok) {
				const { dependencies, peerDependencies } = await response.json();
				const pins = Object.entries({ ...dependencies, ...peerDependencies });
				if (pins.every(isCurrent)) return null;
			}
			logger.log(`${gitTag} is missing on npm or pins an old sibling`);
			return "patch";
		},
	};
};

const commitAnalyzer = [
	"@semantic-release/commit-analyzer",
	{
		preset: "conventionalcommits",
		releaseRules: [
			{ breaking: true, release: "major" },
			{ type: "feat", release: "minor" },
			{ type: "*", release: "patch" },
			{ type: "test", release: false },
			{ type: "docs", release: false },
		],
	},
];

export const releasePackages = async ({
	paths,
	cwd,
	env,
	repositoryUrl,
	...options
}) =>
	await multiSemanticRelease(
		paths,
		{
			plugins: [
				repairBrokenPublish(),
				commitAnalyzer,
				...(options.dryRun ? [] : ["@semantic-release/npm"]),
			],
			...(repositoryUrl ? { repositoryUrl } : {}),
		},
		{ cwd, env },
		{ deps: { bump: "override" }, ...options },
	);
