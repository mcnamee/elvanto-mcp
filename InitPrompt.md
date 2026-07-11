You're a senior cloud developer.

Outcome: I want an MCP server, so that I can ask Claude for details about my Elvanto.com account. For example:

- Ask Elvanto when I am next rostered on at Church.
  - Returns the name of the service and date that I'm next rostered on.
- Use the Elvanto tool to check which songs will be played this Sunday.
  - Returns a list of the Songs for the Sunday services.
- Check Elvanto to tell me who's rostered on the band this week.
  - Returns a list of the people rostered on the band (only)
- Ask Elvanto for my upcoming roster.
  - Returns a list of when I'm rostered on next.
- Use the Elvanto MCP to submit an unavailability for 19 June - 23 June
  - Adds an unavailability for 19 June - 23 June, all day, does not repeat, location: all locations, Reason: "Away"

Requirements:

- This MCP server will be self deployed, per Elvanto user, not a service offered for the public
- Use AWS cloud native tools eg. Lambda
- Authentication should use OAuth
- Requests will be rare - eg. a couple of times a week max - no need for constant running services
- This is a hobby project - it shouldn't cost much to run the service
- Please implement continuous deployment - i.e. when the repo is updated, it should automatically deploy the updates to AWS
- It should be compatible with Claude custom MCPs
- It should be secure - i.e. I don't want my personal Elvanto data/API key to be captured

Please go a build.
