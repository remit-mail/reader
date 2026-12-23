// semantic-release pushes a version's tag before it publishes to npm, so a
// publish that breaks off leaves a tag npm never got, and dependents that still
// pin the siblings from before. No commit shows either.
export const needsRepair = (published, taggedVersions) =>
	!published ||
	Object.entries({
		...published.dependencies,
		...published.peerDependencies,
	}).some(
		([name, version]) =>
			taggedVersions.has(name) && taggedVersions.get(name) !== version,
	);
