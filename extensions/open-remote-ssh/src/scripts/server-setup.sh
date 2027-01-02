#!/usr/bin/env bash
# Server installation script

# What login files can set: to end at the first error or unknown variable, and not to overwrite files
set +euC
echo "%%SCRIPT_ID%%: running"

%%SEND_ENV_VAR_LINES%%

TMP_DIR="${XDG_RUNTIME_DIR:-"/tmp"}"
if [[ ! -w $TMP_DIR ]]; then
  # Set, but not created for this session (su, containers)
  TMP_DIR="/tmp"
fi

DISTRO_VERSION="%%DISTRO_VERSION%%"
DISTRO_COMMIT="%%DISTRO_COMMIT%%"
DISTRO_QUALITY="%%DISTRO_QUALITY%%"
DISTRO_VSCODIUM_RELEASE="%%DISTRO_VSCODIUM_RELEASE%%"

MODIFY_PRODUCT_JSON="%%MODIFY_PRODUCT_JSON%%"

SERVER_APP_NAME="%%SERVER_APP_NAME%%"
SERVER_INITIAL_EXTENSIONS="%%SERVER_INITIAL_EXTENSIONS%%"
SERVER_LISTEN_FLAG="%%SERVER_LISTEN_FLAG%%"
SERVER_DATA_DIR="%%SERVER_DATA_DIR%%"
SERVER_DATA_DIR_FLAG="%%SERVER_DATA_DIR_FLAG%%"
SERVER_DIR="$SERVER_DATA_DIR/bin/$DISTRO_COMMIT"
SERVER_SCRIPT="$SERVER_DIR/bin/$SERVER_APP_NAME"
# The server is downloaded and extracted here, and moved to SERVER_DIR once it is complete, so that an
# interrupted installation is never taken for an installed server.
STAGING_DIR="$SERVER_DATA_DIR/bin/.$DISTRO_COMMIT.partial"
# Machines can share a home folder (NFS): each one runs its own server, with its own state files.
HOST_ID="$( (uname -n 2>/dev/null || echo localhost) | tr -c 'A-Za-z0-9._\n-' '_')"
SERVER_LOGFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.$HOST_ID.log"
SERVER_PIDFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.$HOST_ID.pid"
SERVER_TOKENFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.$HOST_ID.token"
SERVER_PLATFORM="%%SERVER_PLATFORM%%"
SERVER_ARCH="%%SERVER_ARCH%%"
SERVER_CHECKSUM="%%SERVER_CHECKSUM%%"
SERVER_CONNECTION_TOKEN=
SERVER_DOWNLOAD_URL=
SERVER_VALIDATION_FLAG="%%SERVER_VALIDATION_FLAG%%"
SCRIPT_PREVENT_EXIT=%%SCRIPT_PREVENT_EXIT%%
LOCAL_SERVER_DOWNLOAD=%%LOCAL_SERVER_DOWNLOAD%%

DOWNLOAD_MARKER="$STAGING_DIR/.server-local-download.done"
DOWNLOAD_REQUEST_SENT=0

LISTENING_ON=
STARTED_PID=
OS_RELEASE_ID=
PLATFORM=$SERVER_PLATFORM

# Get commit from installed server's product.json
get_installed_commit() {
  if [[ ! -f "$SERVER_DIR/product.json" ]]; then
    return 0
  fi

  sed -n 's/.*"commit"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]\{7,\}\)".*/\1/p' "$SERVER_DIR/product.json" 2>/dev/null | head -n 1
}

# Mimic output from logs of remote-ssh extension
print_install_results() {
  echo "%%SCRIPT_ID%%: start"
  echo "exitCode==$1=="
  echo "listeningOn==$LISTENING_ON=="
  echo "connectionToken==$SERVER_CONNECTION_TOKEN=="
  echo "logFile==$SERVER_LOGFILE=="
  echo "osReleaseId==$OS_RELEASE_ID=="
  echo "platform==$PLATFORM=="
  echo "tmpDir==$TMP_DIR=="
%%ENV_VAR_LINES%%
  echo "%%SCRIPT_ID%%: end"
}

fail_and_exit() {
  print_install_results "$1"
  exit 0
}

print_local_download_request() {
  echo "%%SCRIPT_ID%%: local-download-request"
  echo "platform==$SERVER_PLATFORM=="
  echo "serverArch==$SERVER_ARCH=="
  echo "serverDir==$STAGING_DIR=="
  echo "%%SCRIPT_ID%%: local-download-request-end"
}

# Prints the SHA-256 checksum of a file, or nothing without a tool for that
checksum() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | sed 's/.* //'
  fi
}

await_local_download() {
  local deadline=$((SECONDS + 900)) stalled= size= last=
  while (( SECONDS < deadline )); do
    [[ -f $DOWNLOAD_MARKER ]] && return 0
    # Ends this script when the connection is gone: it would keep the lock, and the next one would wait for it
    echo || exit 1
    # The connection can also be gone without a word. Then what was copied so far does not grow any more
    if [[ -f vscode-server.tar.gz ]]; then
      size="$(wc -c < vscode-server.tar.gz)"
      if [[ $size != "$last" ]]; then
        last="$size"
        stalled=$((SECONDS + 60))
        deadline=$((SECONDS + 900))
      elif (( SECONDS > stalled )); then
        return 1
      fi
    fi
    sleep 0.5 || sleep 1
  done
  return 1
}

# Validate the commit of the installed server against the expected one (DISTRO_COMMIT)
#
# The install directory is named for the client's commit, but the download URL may still return a different build
# (for example, when a version-keyed URL is shared by releases with different commits).
# Reject a present server whose product.json records a different commit,
# so it can be replaced by a fresh download instead of being reused under the wrong directory name.
#
# The validation is bypassed when:
# - no server installed
# - empty or unreadable commit
# - "serverValidation": "force"
# - "serverValidation": "skip"
validate_installed_commit() {
  if [[ ! -f $SERVER_SCRIPT ]] || [[ "$MODIFY_PRODUCT_JSON" == "true" ]] || [[ -n "$SERVER_VALIDATION_FLAG" ]]; then
    return 0
  fi

  local installed
  installed="$(get_installed_commit)"

  [[ -z "$installed" ]] || [[ "$installed" == "$DISTRO_COMMIT" ]]
}

# One lock for each user: another user can't open a lock file that is not theirs. Not in the home folder,
# where file locks may not work (NFS).
LOCKFILE="$TMP_DIR/nazar-server-install-$(id -u).lock"

if command -v flock >/dev/null 2>&1; then
  # Automatic file descriptor allocation ({FD}) requires bash >= 4.1,
  # and macOS still ships bash 3.2, so use a fixed descriptor instead.
  FD=9
  exec 9<>"$LOCKFILE"

  if flock --help 2>&1 | grep -q -- '-w'; then
    # Another window can be downloading the server
    if ! flock -x -w 300 $FD; then
      echo "Error: another installation of the server is still running (lock file $LOCKFILE)"
      fail_and_exit 1
    fi
  else
    ELAPSED=0

    while [[ $ELAPSED -lt 300 ]]; do
        if flock -n -x $FD; then
            break
        fi

        sleep 1

        ELAPSED=$((ELAPSED + 1))
    done

    if [[ $ELAPSED -ge 300 ]]; then
      echo "Error: another installation of the server is still running (lock file $LOCKFILE)"
      fail_and_exit 1
    fi
  fi

  trap "flock -u $FD; trap - EXIT INT HUP; exit" EXIT INT HUP
else
  echo "Warning: flock not available, skipping install lock"
fi

# Check if platform is supported
if ! command -v uname >/dev/null 2>&1; then
  echo "Error: 'uname' command not found, could not get platform/arch data."
  fail_and_exit 1
fi

# https://www.freedesktop.org/software/systemd/man/os-release.html
OS_RELEASE_ID="$(grep -i '^ID=' /etc/os-release 2>/dev/null | sed 's/^ID=//gi' | sed 's/"//g')"
if [[ -z $OS_RELEASE_ID ]]; then
  OS_RELEASE_ID="$(grep -i '^ID=' /usr/lib/os-release 2>/dev/null | sed 's/^ID=//gi' | sed 's/"//g')"
  if [[ -z $OS_RELEASE_ID ]]; then
    OS_RELEASE_ID="unknown"
  fi
fi

# Until December 2026 the server was called buzzsquig-server. Its settings and extensions are taken over once.
if [[ "$SERVER_DATA_DIR" == "$HOME/.nazar-server" && -d "$HOME/.buzzsquig-server" && ! -e "$SERVER_DATA_DIR" ]]; then
  mv "$HOME/.buzzsquig-server" "$SERVER_DATA_DIR" || echo "Warning: could not move $HOME/.buzzsquig-server to $SERVER_DATA_DIR"
fi

# Create installation folder
mkdir -p "$SERVER_DATA_DIR/bin" || {
  echo "Error: cannot create the server folder $SERVER_DATA_DIR"
  fail_and_exit 1
}

# adjust platform for vscodium download, if needed
if [[ $OS_RELEASE_ID = alpine ]]; then
  PLATFORM="alpine"
fi

SERVER_DOWNLOAD_URL="$(echo "%%SERVER_DOWNLOAD_URL_TEMPLATE%%" | sed "s/\${quality}/$DISTRO_QUALITY/g" | sed "s/\${version}/$DISTRO_VERSION/g" | sed "s/\${commit}/$DISTRO_COMMIT/g" | sed "s/\${os}/$PLATFORM/g" | sed "s/\${arch}/$SERVER_ARCH/g" | sed "s/\${release}/$DISTRO_VSCODIUM_RELEASE/g")"

# Validate the commit of the installed server against the expected one (DISTRO_COMMIT)
if ! validate_installed_commit; then
  echo "Installed server commit $(get_installed_commit) does not match $DISTRO_COMMIT, reinstalling"
  rm -rf "$SERVER_DIR"
fi

# Check if server script is already installed
if [[ ! -f $SERVER_SCRIPT ]]; then
  case "$PLATFORM" in
    alpine | darwin | freebsd | linux )
      ;;
    *)
      echo "Error: '$PLATFORM' needs manual installation of remote extension host"
      fail_and_exit 1
      ;;
  esac

  rm -rf "$STAGING_DIR"
  mkdir -p "$STAGING_DIR" && pushd "$STAGING_DIR" > /dev/null || {
    echo "Error: cannot create the server folder $STAGING_DIR"
    fail_and_exit 1
  }

  DOWNLOAD_OK=0
  if [[ "$LOCAL_SERVER_DOWNLOAD" == "always" ]]; then
    print_local_download_request
    DOWNLOAD_REQUEST_SENT=1
    if ! await_local_download; then
      echo "Error: local download transfer did not complete in time"
      fail_and_exit 1
    fi
  else
    if command -v wget >/dev/null 2>&1; then
      wget --tries=3 --timeout=10 --continue --no-verbose -O vscode-server.tar.gz "$SERVER_DOWNLOAD_URL"
      DOWNLOAD_OK=$?
    elif command -v curl >/dev/null 2>&1; then
      curl --fail --retry 3 --connect-timeout 10 --location --show-error --silent --output vscode-server.tar.gz "$SERVER_DOWNLOAD_URL"
      DOWNLOAD_OK=$?
    elif command -v fetch >/dev/null 2>&1; then
      fetch --retry --timeout=10 --quiet --output=vscode-server.tar.gz "$SERVER_DOWNLOAD_URL"
      DOWNLOAD_OK=$?
    else
      echo "Error: no tool to download server binary (wget or curl)"
      DOWNLOAD_OK=1
    fi

    if [[ $DOWNLOAD_OK -ne 0 && "$LOCAL_SERVER_DOWNLOAD" == "auto" ]]; then
      echo "Remote download failed; requesting local download"
      rm -f vscode-server.tar.gz
      print_local_download_request
      DOWNLOAD_REQUEST_SENT=1
      if ! await_local_download; then
        echo "Error: local download transfer did not complete in time"
        fail_and_exit 1
      fi
      DOWNLOAD_OK=0
    fi

    if [[ $DOWNLOAD_OK -ne 0 ]]; then
      echo "Error downloading server from $SERVER_DOWNLOAD_URL"
      rm -rf "$STAGING_DIR"
      fail_and_exit 1
    fi
  fi

  if (( DOWNLOAD_REQUEST_SENT )); then
    if [[ ! -f "$STAGING_DIR/vscode-server.tar.gz" ]]; then
      echo "Error: local download reported complete but no server archive was transferred"
      rm -f "$DOWNLOAD_MARKER"
      fail_and_exit 1
    fi
    rm -f "$DOWNLOAD_MARKER"
  fi

  # The checksum was put into the editor when both were built. It does not come from where the archive comes from.
  ACTUAL_CHECKSUM=
  if [[ -n "$SERVER_CHECKSUM" ]]; then
    ACTUAL_CHECKSUM="$(checksum vscode-server.tar.gz)"
  fi

  # With the right checksum it is complete. Otherwise try to read all of it, which takes seconds.
  if [[ -z "$SERVER_CHECKSUM" || "$ACTUAL_CHECKSUM" != "$SERVER_CHECKSUM" ]]; then
    tar -xOf vscode-server.tar.gz > /dev/null 2>&1 || {
      echo "Error: the downloaded server archive is corrupt or incomplete"
      rm -rf "$STAGING_DIR"
      fail_and_exit 1
    }

    if [[ -n "$ACTUAL_CHECKSUM" ]]; then
      echo "Error: the downloaded server is not the one that was built with this editor: its SHA-256 is $ACTUAL_CHECKSUM and not $SERVER_CHECKSUM. It was not installed. If you chose another server yourself, set remote.SSH.serverValidation to skip."
      rm -rf "$STAGING_DIR"
      fail_and_exit 1
    elif [[ -n "$SERVER_CHECKSUM" ]]; then
      echo "Warning: no tool to check the server archive (sha256sum, shasum or openssl)"
    fi
  fi

  # Most often the disk or the quota is full: show what tar says
  tar -xf vscode-server.tar.gz --strip-components 1 2> tar-errors || {
    echo "Error: cannot extract the server to $STAGING_DIR: $(head -n 1 tar-errors)"
    rm -rf "$STAGING_DIR"
    fail_and_exit 1
  }
  rm -f tar-errors

  rm -f vscode-server.tar.gz

  popd > /dev/null || exit

  rm -rf "$SERVER_DIR"
  mv "$STAGING_DIR" "$SERVER_DIR" || {
    echo "Error: cannot move the server to $SERVER_DIR"
    fail_and_exit 1
  }

  if [[ ! -f $SERVER_SCRIPT ]] || [[ ! -s $SERVER_SCRIPT ]]; then
    echo "Error: server contents are corrupted"

    rm -rf "$SERVER_DIR"

    fail_and_exit 1
  fi

  if ! validate_installed_commit; then
    echo "Error: downloaded server commit $(get_installed_commit) does not match $DISTRO_COMMIT"
    echo "Check that remote.SSH.serverDownloadUrlTemplate resolves to the server for this build; a \${commit} keyed URL cannot be ambiguous"

    rm -rf "$SERVER_DIR"

    fail_and_exit 1
  fi
else
  echo "Server script already installed in $SERVER_SCRIPT"
fi

# Modify the commit in the remote server to match the local value
if [[ "$MODIFY_PRODUCT_JSON" == "true" ]]; then
  if command -v sed >/dev/null 2>&1; then
    echo "Will modify product.json on remote to match the commit value"
    sed -i -E 's/"commit": "[0-9a-f]+",/"commit": "'"$DISTRO_COMMIT"'",/' "$SERVER_DIR/product.json";
  else
    echo "Cannot find the 'sed' command, make sure it is installed to modify product.json with the matching commit."
  fi
fi

# The processes of this machine, with their ids. Small containers often have no ps.
list_processes() {
  if command -v ps >/dev/null 2>&1; then
    ps -o pid,args -A 2>/dev/null || ps -o pid,args
  else
    local file
    for file in /proc/[0-9]*/cmdline; do
      echo "${file//[!0-9]/} $(tr '\0' ' ' < "$file")"
    done 2>/dev/null
  fi
}

# Try to find if server is already running
# The file is empty if the disk was full
if [[ -s "$SERVER_PIDFILE" ]]; then
  SERVER_PID="$(cat "$SERVER_PIDFILE")"
  SERVER_RUNNING_PROCESS="$(list_processes | grep -E "^ *$SERVER_PID " | grep -F -- "$SERVER_SCRIPT")"
else
  SERVER_RUNNING_PROCESS="$(list_processes | grep -F -- "$SERVER_SCRIPT" | grep -v grep)"
fi

if [[ -z $SERVER_RUNNING_PROCESS ]]; then
  if [[ -f "$SERVER_LOGFILE" ]]; then
    rm "$SERVER_LOGFILE"
  fi
  if [[ -f "$SERVER_TOKENFILE" ]]; then
    rm "$SERVER_TOKENFILE"
  fi

  touch "$SERVER_TOKENFILE"
  chmod 600 "$SERVER_TOKENFILE"
  # Made here and not sent with this script: every user of this machine can read the command line that has the script
  SERVER_CONNECTION_TOKEN="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  if [[ ${#SERVER_CONNECTION_TOKEN} -ne 32 ]]; then
    echo "Error: cannot make a connection token from /dev/urandom"
    fail_and_exit 1
  fi
  # Most often the disk or the quota is full: show what bash says
  if ! WRITE_ERROR="$( (echo "$SERVER_CONNECTION_TOKEN" > "$SERVER_TOKENFILE") 2>&1)"; then
    echo "Error: cannot write to the server folder $SERVER_DATA_DIR: ${WRITE_ERROR##*: }"
    fail_and_exit 1
  fi

  # The server must not keep the install lock (descriptor 9) after this script
  "$SERVER_SCRIPT" --start-server --host=127.0.0.1 "$SERVER_LISTEN_FLAG" ${SERVER_DATA_DIR_FLAG:+"$SERVER_DATA_DIR_FLAG"} $SERVER_VALIDATION_FLAG $SERVER_INITIAL_EXTENSIONS --connection-token-file "$SERVER_TOKENFILE" --telemetry-level off --enable-remote-auto-shutdown --accept-server-license-terms &> "$SERVER_LOGFILE" 9>&- &
  STARTED_PID=$!
  echo $STARTED_PID > "$SERVER_PIDFILE"
else
  echo "Server script is already running $SERVER_SCRIPT"
fi

if [[ -f "$SERVER_TOKENFILE" ]]; then
  SERVER_CONNECTION_TOKEN="$(cat "$SERVER_TOKENFILE")"
else
  echo "Error: server token file not found $SERVER_TOKENFILE"
  fail_and_exit 1
fi

waitUntil=$((SECONDS+60))
while (( SECONDS < waitUntil )); do
  if [[ -f "$SERVER_LOGFILE" ]]; then
    if [[ -n "$(cat "$SERVER_LOGFILE" | grep 'Error loading shared library libstdc++.so')" ]]; then
      echo "Error: missing libstdc++"
      break;
    fi

    LISTENING_ON="$(cat "$SERVER_LOGFILE" | grep -E 'Extension host agent listening on .+' | sed 's/Extension host agent listening on //')"
    if [[ -n $LISTENING_ON ]]; then
      break
    fi
  fi

  if [[ -n $STARTED_PID ]] && ! kill -0 $STARTED_PID 2>/dev/null; then
    # It has already exited, for example on a system that it does not support
    break
  fi

  # The server often needs less than half a second. Some systems may not support fractional time
  sleep 0.1 || sleep 1
done

if [[ ! -f "$SERVER_LOGFILE" ]]; then
  echo "Error: server log file not found $SERVER_LOGFILE"
  fail_and_exit 1
fi
if [[ -z $LISTENING_ON ]]; then
  echo "Error: server did not start successfully. The end of its log:"
  tail -n 5 "$SERVER_LOGFILE"
  fail_and_exit 1
fi

# Each update of the editor comes with another server of some 250 MB. Keeps the three that were used last, and those that still run.
remove_old_servers() {
  local processes commit dir recent=0
  processes="$(list_processes)"
  # Without this one in the list, it says nothing about the others either
  [[ $processes == *"/bin/$DISTRO_COMMIT/"* ]] || return 0
  # Connecting counts as using it
  touch "$SERVER_DIR"

  while IFS= read -r commit; do
    # Only what this script made
    [[ $commit =~ ^[0-9a-f]{40}$ && ! -L "$SERVER_DATA_DIR/bin/$commit" && -f "$SERVER_DATA_DIR/bin/$commit/product.json" ]] || continue
    recent=$((recent + 1))
    if [[ $recent -le 3 || $commit == "$DISTRO_COMMIT" || $processes == *"/bin/$commit/"* ]]; then
      continue
    fi
    # It can run on another machine with the same home folder (NFS), such as a node of a cluster, whose processes are not seen here
    if [[ -n "$(find "$SERVER_DATA_DIR" -maxdepth 1 -name ".$commit.*" ! -name ".$commit.$HOST_ID.*" -mtime -30 2>&1)" ]]; then
      continue
    fi
    # First out of the way, so that a server is never there in part
    if mv "$SERVER_DATA_DIR/bin/$commit" "$SERVER_DATA_DIR/bin/.$commit.old"; then
      rm -f "$SERVER_DATA_DIR/.$commit".*
    fi
  done < <(ls -1t "$SERVER_DATA_DIR/bin")

  # Also those that were not removed completely the last time
  for dir in "$SERVER_DATA_DIR"/bin/.*.old; do
    if [[ ${dir##*/} =~ ^\.[0-9a-f]{40}\.old$ && -d $dir && ! -L $dir ]]; then
      (trap '' HUP; rm -rf "$dir") < /dev/null > /dev/null 2>&1 9>&- &
    fi
  done
}
remove_old_servers 2> /dev/null

# Finish server setup
print_install_results 0

# Release lock
if [[ -n "$FD" ]]; then
  flock -u "$FD" 2>/dev/null || true
  exec 9>&-
  trap - EXIT INT HUP
fi

if (( SCRIPT_PREVENT_EXIT )); then
  while true;
    do sleep 150;
    printf ' ';
  done
fi
