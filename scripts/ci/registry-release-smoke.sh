#!/usr/bin/env bash
# Validate one immutable npm release before any downstream deployment dispatch.

recovery() {
	echo "::error::${1}" >&2
	echo "::error::npm versions are immutable. Do not unpublish ${VERSION}. Fix forward by publishing a new version from the intended commit, then rerun registry validation. Downstream deploy dispatches remain blocked." >&2
	return 0
}

registry_smoke_failure_classification() {
	case "${1:-}" in
		22) printf '%s\n' "configuration" ;;
		20) printf '%s\n' "install" ;;
		21) printf '%s\n' "behavior" ;;
		*) printf '%s\n' "install-or-behavior" ;;
	esac
	return 0
}

registry_release_smoke_main() {
	set -euo pipefail
	local root_dir version registry_url registry_authority metadata_status smoke_status classification package_name registry_packages rc_tag_arg core_tarball release_asset_url
	local -a package_args=()
	local -a package_names=()
	core_tarball=""
	root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
	cd "$root_dir"

	if [[ "${IS_STABLE:-}" == "true" ]]; then
		version="${STABLE_VERSION:-}"
	else
		version="${RC_VERSION:-}"
	fi
	VERSION="$version"

	if [[ -z "$version" || -z "${GITHUB_SHA:-}" ]]; then
		echo "REGISTRY RELEASE FAIL [configuration]: exact version and GITHUB_SHA are required." >&2
		return 1
	fi

	registry_url="${NPM_CONFIG_REGISTRY:-https://registry.npmjs.org}"
	case "$registry_url" in
		*"?"* | *"#"*)
			echo "REGISTRY RELEASE FAIL [configuration]: registry URL must not include a query or fragment." >&2
			return 1
			;;
		http://* | https://*) ;;
		*)
			echo "REGISTRY RELEASE FAIL [configuration]: registry URL must use HTTP or HTTPS." >&2
			return 1
			;;
	esac
	registry_authority="${registry_url#*://}"
	registry_authority="${registry_authority%%/*}"
	case "$registry_authority" in
		"" | *"@"* | *"?"* | *"#"*)
			echo "REGISTRY RELEASE FAIL [configuration]: registry URL authority is invalid." >&2
			return 1
			;;
	esac

	# Reuse the publish manifest enumeration so validation cannot silently omit a
	# new first-party package or a runtime package emitted from an extension.
	source "$root_dir/scripts/ci/publish-npm-packages.sh"
	if ! validate_npm_core_publish_suspended; then
		echo "REGISTRY RELEASE FAIL [configuration]: NPM_CORE_PUBLISH_SUSPENDED must be true or false." >&2
		return 1
	fi
	if npm_core_publish_suspended && [[ "${IS_STABLE:-}" == "true" ]]; then
		echo "REGISTRY RELEASE FAIL [configuration]: stable releases are not supported while npm publication of veryfront is suspended." >&2
		return 1
	fi
	# RELEASE_ASSET_URL selects release-asset validation: every first-party
	# package installs from the GitHub release of this exact version and npm is
	# never consulted for them, as a framework pin installs them.
	release_asset_url="${RELEASE_ASSET_URL:-}"
	if [[ -n "$release_asset_url" ]]; then
		if [[ "$release_asset_url" != "https://github.com/veryfront/veryfront/releases/download/v${version}" ]]; then
			echo "REGISTRY RELEASE FAIL [configuration]: RELEASE_ASSET_URL must be the download URL of release v${version}." >&2
			return 1
		fi
		while IFS= read -r package_name; do
			package_names+=("$package_name")
			if [[ "${VF_NPM_SMOKE_DRY_RUN:-}" == "1" ]]; then
				printf 'RELEASE_ASSET_PACKAGE=%s\n' "$package_name"
			fi
		done < <(package_names_from_workspace)
		if [[ "${VF_NPM_SMOKE_DRY_RUN:-}" == "1" ]]; then
			return 0
		fi
		printf -v registry_packages '%s\n' "${package_names[@]}"
		set +e
		VF_NPM_REGISTRY_PACKAGES="$registry_packages" \
			VF_NPM_REGISTRY_URL="$registry_url" \
			VF_NPM_REGISTRY_VERSION="$version" \
			VF_NPM_RELEASE_ASSET_URL="$release_asset_url" \
			deno run -A "$root_dir/scripts/test/npm-install-smoke.ts"
		smoke_status=$?
		set -e
		if [[ "$smoke_status" -ne 0 ]]; then
			classification="$(registry_smoke_failure_classification "$smoke_status")"
			echo "::error::Release asset ${classification} smoke failed for ${version}. Downstream deploy dispatches remain blocked." >&2
			return 1
		fi
		echo "Release asset smoke: ${version} passed install, API, page, and workflow checks from its release assets."
		return 0
	fi

	while IFS= read -r package_name; do
		package_names+=("$package_name")
		# While npm refuses the core, it is validated from the tested tarball
		# below instead of from registry metadata.
		if [[ "$package_name" == "veryfront" ]] && npm_core_publish_suspended; then
			if [[ "${VF_NPM_SMOKE_DRY_RUN:-}" == "1" ]]; then
				printf 'REGISTRY_CORE_SOURCE=release-tarball\n'
			fi
			continue
		fi
		package_args+=(--package "$package_name")
		if [[ "${VF_NPM_SMOKE_DRY_RUN:-}" == "1" ]]; then
			printf 'REGISTRY_PACKAGE_SPEC=%s@%s\n' "$package_name" "$version"
		fi
	done < <(package_names_from_workspace)

	if [[ "${VF_NPM_SMOKE_DRY_RUN:-}" == "1" ]]; then
		return 0
	fi
	printf -v registry_packages '%s\n' "${package_names[@]}"

	if npm_core_publish_suspended; then
		if [[ "${NPM_PACK_DIR:-}" != /* || ! -d "${NPM_PACK_DIR}" ]]; then
			echo "REGISTRY RELEASE FAIL [configuration]: NPM_PACK_DIR must name the tested npm artifact directory while npm publication of veryfront is suspended." >&2
			return 1
		fi
		if ! VERSION="$version" verify_npm_compatibility_artifact; then
			recovery "Tested npm artifact verification failed."
			return 1
		fi
		if ! core_tarball="$(VERSION="$version" canonical_tarball_for_package_name veryfront)" || [[ ! -f "$core_tarball" ]]; then
			recovery "Tested veryfront tarball is missing from the npm artifact."
			return 1
		fi
	fi

	rc_tag_arg=""
	if [[ "${IS_STABLE:-}" != "true" ]]; then
		rc_tag_arg="--require-rc-tag"
	fi

	set +e
	deno run --no-config --no-lock --allow-net="$registry_authority" \
		--allow-env=VF_REGISTRY_PROPAGATION_ATTEMPTS,VF_REGISTRY_PROPAGATION_DELAY_MS \
		"$root_dir/scripts/ci/registry-release-integrity.ts" \
		--version "$version" \
		--git-head "$GITHUB_SHA" \
		--registry-url "$registry_url" \
		${rc_tag_arg:+$rc_tag_arg} \
		"${package_args[@]}"
	metadata_status=$?
	set -e
	if [[ "$metadata_status" -ne 0 ]]; then
		recovery "Exact-version registry metadata validation failed."
		return 1
	fi

	set +e
	VF_NPM_REGISTRY_PACKAGES="$registry_packages" \
		VF_NPM_REGISTRY_URL="$registry_url" \
		VF_NPM_REGISTRY_VERSION="$version" \
		VF_NPM_REGISTRY_CORE_TARBALL="$core_tarball" \
		deno run -A "$root_dir/scripts/test/npm-install-smoke.ts"
	smoke_status=$?
	set -e
	if [[ "$smoke_status" -ne 0 ]]; then
		classification="$(registry_smoke_failure_classification "$smoke_status")"
		recovery "Exact-version registry ${classification} smoke failed."
		return 1
	fi

	echo "Registry release smoke: ${version} passed exact-version metadata, install, API, page, and workflow checks."
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
	registry_release_smoke_main "$@"
fi
