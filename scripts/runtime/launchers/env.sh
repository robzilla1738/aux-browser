# Source from Bash before invoking a tool in the Aux task runtime.
runtime_env=${BASH_SOURCE[0]}
case $runtime_env in
    */*) runtime_env=${runtime_env%/*} ;;
    *) runtime_env=. ;;
esac
AUX_SKILL_RUNTIME=$(CDPATH= builtin cd -P -- "$runtime_env" && builtin pwd -P) || return
unset runtime_env
runtime_cache=${AUX_SKILL_RUNTIME_TMP:-"$AUX_SKILL_RUNTIME/tmp"}

unset NODE_OPTIONS PYTHONHOME PYTHONPATH
PATH="$AUX_SKILL_RUNTIME/bin:$PATH"
NODE_PATH="$AUX_SKILL_RUNTIME/node/lib/node_modules"
NPM_CONFIG_PREFIX="$AUX_SKILL_RUNTIME/node"
NPM_CONFIG_CACHE="$runtime_cache/npm-cache"
NPM_CONFIG_USERCONFIG="$AUX_SKILL_RUNTIME/.npmrc"
VIRTUAL_ENV="$AUX_SKILL_RUNTIME/python/venv"
OPENSSL_CONF="$AUX_SKILL_RUNTIME/openssl.cnf"
PIP_CACHE_DIR="$runtime_cache/pip-cache"
PIP_REQUIRE_VIRTUALENV=1
PYTHONNOUSERSITE=1

export AUX_SKILL_RUNTIME PATH NODE_PATH NPM_CONFIG_PREFIX NPM_CONFIG_CACHE NPM_CONFIG_USERCONFIG
export VIRTUAL_ENV OPENSSL_CONF PIP_CACHE_DIR PIP_REQUIRE_VIRTUALENV PYTHONNOUSERSITE
unset runtime_cache
