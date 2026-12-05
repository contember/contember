#!/bin/bash

# The server outlives this step, so its output goes to a file that a later step can print.
bun ./dist/start.js >"${ENGINE_SERVER_LOG:-engine-server.log}" 2>&1 &

max_retry=20
counter=0
until curl --silent --fail localhost:${CONTEMBER_PORT:-4000}/;
do
   sleep 1
   [[ counter -eq $max_retry ]] && echo "Failed!" && exit 1
   echo "Trying again. Try #$counter"
   ((counter++))
done

echo "Ok!"
exit 0
