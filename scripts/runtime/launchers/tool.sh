#!/bin/sh
runtime=$(CDPATH= cd -P -- "${0%/*}/.." && pwd -P) || exit
@RUN@
