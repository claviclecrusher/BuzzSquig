#!/bin/sh
# Prepares the user of the SSH server for python.mts: a folder with a venv, and conda with an environment
# "ml" (left out with the argument --no-conda). Run as that user; needs python3-venv and curl.
set -e
mkdir -p ~/python-e2e
python3 -m venv ~/python-e2e/.venv
if [ "$1" != --no-conda ]; then
	curl -fsSL -o /tmp/miniforge.sh https://github.com/conda-forge/miniforge/releases/latest/download/Miniforge3-Linux-x86_64.sh
	sh /tmp/miniforge.sh -b -p ~/miniforge3 > /dev/null
	~/miniforge3/bin/conda create -q -y -n ml python=3.12 > /dev/null
	~/miniforge3/bin/conda init bash > /dev/null
fi
