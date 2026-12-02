#!/bin/sh
set -eu

directory="$1"
close_marker="$directory/.qiplus-complete"
touch "$close_marker.tmp"
mv "$close_marker.tmp" "$close_marker"
