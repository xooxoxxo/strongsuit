#!/bin/sh
# Stands in for /usr/bin/open: logs how many arguments it got, and them.
echo "$# $*" >> "$0.log"
