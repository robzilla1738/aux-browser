#!/usr/bin/env python3
"""Write the held-out launcher router benchmark, cases.json, from invented examples.

Every query, title, address and file name here is made up. The benchmark keeps the
launcher's mix: 600 cases over eight slices and two surfaces (Cmd-T in the browser and the
Mini popup over another app), the expected intent and Ask route of each case, and the
context the launcher sends with a query. `items` lists the invented local items of each
surface (tabs, bookmarks, history, chats and settings for Cmd-T; apps and files for Mini),
and each case names by index the ones the launcher would match the query against, so the
lexical tier comes from the extension's own scorer.

  python3 -B scripts/launcher-ml/make_cases.py           rewrite cases.json
  python3 -B scripts/launcher-ml/make_cases.py --check   fail if cases.json is stale
"""
import argparse
import json
import random
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CASES = HERE / 'cases.json'
SEED = 20261218

FINDER = {'bundleId': 'com.apple.finder', 'name': 'Finder'}
XCODE = {'bundleId': 'com.apple.dt.Xcode', 'name': 'Xcode'}
SLACK = {'bundleId': 'com.tinyspeck.slackmacgap', 'name': 'Slack'}
VSCODE = {'bundleId': 'com.microsoft.VSCode', 'name': 'Visual Studio Code'}
OBSIDIAN = {'bundleId': 'md.obsidian', 'name': 'Obsidian'}
AUX = {'bundleId': 'dev.aux.browser', 'name': 'Aux'}

# Local items for Cmd-T: open tabs, bookmarks, history and chats of an invented workspace.
TABS = [
    ('open-tab', 'Ledgerly — Invoices', 'https://app.ledgerly.example/invoices'),
    ('open-tab', 'Harbor Status Dashboard', 'https://status.harbor.example/'),
    ('open-tab', 'Quill Docs — Getting Started', 'https://docs.quill.example/start'),
    ('open-tab', 'Orbit Tracker — Sprint 31', 'https://orbit.example/board/sprint-31'),
    ('open-tab', 'Fernway Recipes — Lemon Tart', 'https://fernway.example/recipes/lemon-tart'),
    ('bookmark', 'Pinecrest Library Catalog', 'https://catalog.pinecrest.example/'),
    ('bookmark', 'Tidewater Weather Station', 'https://tidewater.example/station/12'),
    ('bookmark', 'Marlow Design System', 'https://design.marlow.example/tokens'),
    ('bookmark', 'Copperleaf Payroll', 'https://payroll.copperleaf.example/'),
    ('history', 'Velvet Trail Hiking Map', 'https://trails.velvet.example/map'),
    ('history', 'Kestrel Analytics — Weekly Report', 'https://kestrel.example/reports/weekly'),
    ('history', 'Brightwell Forum — Release Thread', 'https://forum.brightwell.example/t/release'),
    ('chat', 'Garden irrigation plan', ''),
    ('chat', 'Onboarding checklist draft', ''),
    ('chat', 'Bike commute route ideas', ''),
    ('aux-space', 'Studio', ''),
    ('aux-space', 'Household', ''),
    ('aux-settings', 'Settings: Appearance', ''),
    ('aux-settings', 'Settings: Shortcuts', ''),
    ('aux-command', 'Developer tools', ''),
]
# Local items for the Mini popup: apps and files on an invented Mac.
FILES = [
    ('app', 'Simulator', '/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app'),
    ('app', 'Preview', '/System/Applications/Preview.app'),
    ('app', 'Calendar', '/System/Applications/Calendar.app'),
    ('app', 'Activity Monitor', '/System/Applications/Utilities/Activity Monitor.app'),
    ('file', 'harvest-festival-budget.numbers', '~/Documents/Volunteering/harvest-festival-budget.numbers'),
    ('file', 'kayak-rental-waiver.pdf', '~/Downloads/kayak-rental-waiver.pdf'),
    ('file', 'Greenhouse Sensor Notes.md', '~/Documents/Projects/Greenhouse/Greenhouse Sensor Notes.md'),
    ('file', 'TidePoolViewModel.swift', '~/Developer/TidePool/Sources/TidePoolViewModel.swift'),
    ('file', 'SettingsSheet.swift', '~/Developer/TidePool/Sources/SettingsSheet.swift'),
    ('file', 'choir-rehearsal-schedule.pages', '~/Documents/Choir/choir-rehearsal-schedule.pages'),
    ('file', 'Roofing Quote — Draft.docx', '~/Documents/House/Roofing Quote — Draft.docx'),
    ('file', 'marathon-training-log.csv', '~/Documents/Running/marathon-training-log.csv'),
]

NAV_CMD_T = [
    # (query, target title, kind, address)
    ('ledgerly invoices', 'Ledgerly — Invoices', 'open-tab', 'https://app.ledgerly.example/invoices'),
    ('harbor status', 'Harbor Status Dashboard', 'open-tab', 'https://status.harbor.example/'),
    ('quill docs', 'Quill Docs — Getting Started', 'open-tab', 'https://docs.quill.example/start'),
    ('orbit sprint', 'Orbit Tracker — Sprint 31', 'open-tab', 'https://orbit.example/board/sprint-31'),
    ('lemon tart', 'Fernway Recipes — Lemon Tart', 'open-tab', 'https://fernway.example/recipes/lemon-tart'),
    ('pinecrest catalog', 'Pinecrest Library Catalog', 'bookmark', 'https://catalog.pinecrest.example/'),
    ('tidewater', 'Tidewater Weather Station', 'bookmark', 'https://tidewater.example/station/12'),
    ('marlow tokens', 'Marlow Design System', 'bookmark', 'https://design.marlow.example/tokens'),
    ('copperleaf', 'Copperleaf Payroll', 'bookmark', 'https://payroll.copperleaf.example/'),
    ('velvet trail map', 'Velvet Trail Hiking Map', 'history', 'https://trails.velvet.example/map'),
    ('kestrel weekly', 'Kestrel Analytics — Weekly Report', 'history', 'https://kestrel.example/reports/weekly'),
    ('brightwell release thread', 'Brightwell Forum — Release Thread', 'history', 'https://forum.brightwell.example/t/release'),
    ('garden irrigation', 'Garden irrigation plan', 'chat', ''),
    ('onboarding checklist', 'Onboarding checklist draft', 'chat', ''),
    ('bike commute', 'Bike commute route ideas', 'chat', ''),
    ('studio space', 'Studio', 'aux-space', ''),
    ('household', 'Household', 'aux-space', ''),
    ('appearance settings', 'Settings: Appearance', 'aux-settings', ''),
    ('shortcuts settings', 'Settings: Shortcuts', 'aux-settings', ''),
    ('dev tools', 'Developer tools', 'aux-command', ''),
]
NAV_CMD_T_EXTRA = [
    ('Saltmarsh Co-op Newsletter', 'https://saltmarsh.example/news', 'bookmark'),
    ('Juniper Grants Portal', 'https://grants.juniper.example/apply', 'bookmark'),
    ('Wrenfield School Calendar', 'https://wrenfield.example/calendar', 'history'),
    ('Amberline Transit Times', 'https://amberline.example/times', 'history'),
    ('Northgate Clinic Portal', 'https://portal.northgate.example/', 'open-tab'),
    ('Fable & Fern Bookshop', 'https://fableandfern.example/', 'bookmark'),
    ('Lattice CI — Builds', 'https://ci.lattice.example/builds', 'open-tab'),
    ('Riverbend Rowing Club', 'https://riverbend.example/club', 'bookmark'),
    ('Sorrel Meal Planner', 'https://sorrel.example/planner', 'open-tab'),
    ('Thistle Photo Archive', 'https://photos.thistle.example/2025', 'history'),
    ('Granite Cloud Console', 'https://console.granite.example/', 'open-tab'),
    ('Mosswood Community Garden', 'https://mosswood.example/garden', 'bookmark'),
    ('Pebble Budget Sheet', 'https://sheets.pebble.example/budget', 'open-tab'),
    ('Heron Point Tide Tables', 'https://heronpoint.example/tides', 'history'),
    ('Cobalt API Reference', 'https://cobalt.example/api', 'bookmark'),
]
NAV_MINI_FINDER = [
    ('harvest festival budget', 'harvest-festival-budget.numbers', 'file'),
    ('kayak waiver', 'kayak-rental-waiver.pdf', 'file'),
    ('greenhouse sensor notes', 'Greenhouse Sensor Notes.md', 'file'),
    ('choir rehearsal', 'choir-rehearsal-schedule.pages', 'file'),
    ('roofing quote', 'Roofing Quote — Draft.docx', 'file'),
    ('marathon log', 'marathon-training-log.csv', 'file'),
    ('preview', 'Preview', 'app'),
    ('calendar', 'Calendar', 'app'),
    ('activity monitor', 'Activity Monitor', 'app'),
    ('open activity monitor', 'Activity Monitor', 'app'),
    ('open calendar app', 'Calendar', 'app'),
]
NAV_MINI_FINDER_EXTRA = [
    'pottery-class-receipt.pdf', 'Neighborhood Watch Minutes.docx', 'violin-scales.pdf',
    'campsite-reservations.numbers', 'Seed Swap Flyer.pages', 'insulation-estimate.pdf',
    'Book Club Picks.md', 'beekeeping-inspection-log.csv', 'Lantern Festival Map.png',
    'Recital Program.key', 'solar-panel-specs.pdf', 'Moving Day Checklist.md',
    'canoe-trip-packing.txt', 'Quilt Pattern Sketch.png', 'Thermostat Manual.pdf',
    'Tutoring Invoices 2026.numbers', 'Pond Liner Measurements.md', 'Bread Starter Notes.md',
    'Ferry Tickets.pdf', 'Library Fines Appeal.docx', 'Rain Barrel Plans.pdf',
    'Herb Spiral Layout.png',
]
NAV_MINI_XCODE = [
    ('tidepoolviewmodel', 'TidePoolViewModel.swift', 'file'),
    ('settings sheet swift', 'SettingsSheet.swift', 'file'),
    ('simulator', 'Simulator', 'app'),
    ('open simulator', 'Simulator', 'app'),
]
NAV_MINI_XCODE_EXTRA = [
    'ReefCatalogStore.swift', 'CoralDetailView.swift', 'SpeciesSearchField.swift',
    'TideChartRenderer.swift', 'DiveLogExporter.swift', 'BuoyFeedClient.swift',
    'ReefMapAnnotations.swift', 'SnorkelSpotRow.swift', 'WaveHeightFormatter.swift',
    'Info-Reef.plist', 'ReefKitTests.swift', 'LagoonSyncEngine.swift', 'KelpForestView.swift',
]

WEB_TOPICS = [
    'sourdough hydration percentage', 'how long to steep oolong tea', 'blue jay call meaning',
    'best time to plant garlic zone 6', 'how to fix squeaky hardwood stairs', 'paddleboard size chart',
    'what causes northern lights', 'tram 28 route map', 'how many cups in a quart',
    'why do cats knead blankets', 'drywall anchor weight limit', 'origin of the word quarantine',
    'shoulder season travel iceland', 'crochet magic ring tutorial', 'how to descale espresso machine',
    'difference between baking soda and powder', 'tire pressure for road bike 28mm', 'leap year rules explained',
    'fern care low light', 'how to read a topographic map', 'lighthouse tours near portland maine',
    'symptoms of overwatered succulents', 'history of the bicycle', 'how deep to plant tulip bulbs',
    'beginner watercolor supplies list', 'national park pass price', 'how to sharpen a chisel',
    'mushroom identification guide', 'why is the sky orange at sunset', 'compost bin ratio greens browns',
    'rust error e0502 borrowed as mutable', 'python zipfile extract all', 'css grid auto fill minmax',
    'sqlite upsert syntax', 'swift async let example', 'git rebase onto another branch',
    'regex lookbehind javascript support', 'bash loop over lines in file', 'http 429 retry after header',
    'unicode normalization nfc vs nfd', 'json schema oneof example', 'utf8 byte order mark',
    'homemade pasta without machine', 'how to whistle with fingers', 'snow tire tread depth',
    'cast iron seasoning oil', 'meteor shower dates', 'how to tie a bowline knot', 'kombucha second ferment',
    'sea glass beaches', 'piano pedal names', 'chess opening for beginners', 'cheap flights to oslo',
    'museum free days', 'rain jacket waterproof rating', 'how to clean suede shoes', 'cherry blossom forecast',
    'vinyl record cleaning', 'tomato blossom end rot', 'how to start a worm farm', 'tide chart explained',
    'bird feeder squirrel proof', 'how to patch a bike tube', 'telescope for beginners',
    'what is a roth conversion', 'sunrise time tomorrow', 'how to waterproof a deck', 'banana bread recipe',
    'is pluto a planet', 'how to prune hydrangeas', 'origami crane instructions', 'learn morse code',
    'eclipse viewing glasses', 'cold plunge benefits', 'how to grow basil indoors', 'wool vs down jacket',
    'ferry schedule san juan islands', 'jam canning safety', 'how to reset airpods', 'avalanche forecast',
    'world clock', 'currency exchange history chart', 'library card online signup', 'puppy teething tips',
    'how to remove rust from tools', 'crossword clue cheese spread', 'how hot is lava', 'sauerkraut recipe',
    'electric bike laws', 'how to fold a fitted sheet', 'stargazing apps', 'why do leaves change color',
    'easy guitar songs', 'how to make cold brew', 'birdhouse dimensions', 'tea kettle whistle fix',
    'how to winterize a garden hose', 'oldest tree in the world', 'how to measure ring size',
    'translation of merci beaucoup',
]

ASK_CMD_T = [
    'draft a thank you note to the volunteers who ran the bake sale',
    'write a short toast for my sister\'s graduation dinner',
    'help me plan a three day road trip along the coast with kids',
    'explain compound interest like I am twelve',
    'write a polite email asking my landlord to fix the heater',
    'give me a weekly chore chart for two roommates',
    'brainstorm names for a neighborhood tool library',
    'outline a ten minute talk about rainwater harvesting',
    'write a haiku about the first snow',
    'help me prepare questions for a parent teacher conference',
    'turn my grocery list into meals for the week',
    'write a cover letter for a part time library assistant job',
    'explain how vaccines train the immune system',
    'summarize the causes of the french revolution in five points',
    'help me write a eulogy for my grandfather who loved fishing',
    'suggest a beginner strength routine with no equipment',
    'write a bedtime story about a lighthouse keeper and a seal',
    'what should I ask a contractor before hiring them',
    'draft a message declining a wedding invitation kindly',
    'make a packing list for a rainy camping weekend',
    'explain the difference between weather and climate',
    'write a python function that groups photos by month',
    'help me debug why my sourdough is so dense',
    'compare renting and buying a home for a young family',
    'write a limerick about a forgetful robot',
    'plan a birthday party for a seven year old who loves dinosaurs',
    'give me talking points for asking for a raise',
    'explain how a heat pump works',
    'draft an agenda for a community garden meeting',
    'help me write a lost cat poster',
    'write a swift extension that rounds dates to the nearest hour',
    'teach me the basics of reading sheet music',
    'suggest five easy houseplants for a dark apartment',
    'help me respond to a negative review of my bakery',
    'write a short bio for a local pottery teacher',
    'explain what an index fund is and why people like them',
    'create a study plan for learning spanish in three months',
    'help me split a restaurant bill fairly when people ordered different things',
    'draft a reminder email about the overdue club dues',
    'write a quiz about the solar system for fourth graders',
    'explain why bread rises',
    'give me ideas for a rainy day with toddlers',
    'help me write instructions for a house sitter',
    'translate this into polite japanese: thank you for your help today',
    'write a regex that matches us zip codes',
    'what are good questions to ask at the end of an interview',
    'help me plan a vegetable garden layout for a small yard',
    'write an apology to a friend for missing their recital',
    'explain how noise cancelling headphones work',
    'draft a welcome message for new members of our running club',
]
ASK_MINI_SLACK = [
    'rewrite my reply so it sounds friendlier',
    'draft a reply saying I can cover the thursday shift',
    'summarize what the team decided about the launch date',
    'help me say no to this meeting without sounding rude',
    'write a quick update that the build is fixed',
    'turn my notes into a short standup message',
    'draft a message congratulating the team on the release',
    'make this announcement shorter and clearer',
    'reply asking for the slides from yesterday\'s demo',
    'write a gentle nudge about the pending review',
    'draft a note welcoming the two new interns',
    'help me explain the outage to customers in plain words',
    'write a thank you to the support team for the weekend',
    'suggest a channel name for the new hiring project',
    'draft a message asking who owns the billing alerts',
    'rewrite this so it is less defensive',
    'help me ask for feedback on my design proposal',
    'draft a reminder that the office is closed friday',
    'write a reply agreeing to move the sync to tuesday',
    'summarize this thread in three bullet points',
    'help me phrase a question about the new expense policy',
    'draft a friendly reminder to fill out the survey',
    'write a short message introducing myself to the team',
    'turn this long message into a short checklist',
    'draft a reply asking for the deadline in writing',
]
ASK_MINI_VSCODE = [
    'explain what this regex does',
    'write unit tests for the date parser',
    'why does this loop never finish',
    'refactor this function to avoid the nested callbacks',
    'add error handling to the file upload code',
    'convert this javascript class to typescript',
    'write a docstring for the csv importer',
    'how can I make this query faster',
    'explain the difference between map and flatmap here',
    'write a script that renames files by their creation date',
    'suggest better names for these variables',
    'find the bug in this binary search',
    'write a dockerfile for this flask app',
    'explain why this promise is never resolved',
    'generate a sql migration that adds an index on email',
    'help me split this component into smaller pieces',
    'write a bash one liner to count lines in all markdown files',
    'explain this stack trace',
    'make this function pure and testable',
    'write a github actions job that runs the tests',
    'convert these callbacks to async await',
    'how should I structure the config for staging and production',
    'write a type for this json response',
    'explain what this makefile target does',
    'add input validation to the signup handler',
]

PAGE_SINGLE = [
    'summarize this article', 'what are the key dates on this page', 'explain this page simply',
    'list the ingredients from this recipe', 'what is the main argument here', 'translate this page to french',
    'pull out the action items from this page', 'what does this paragraph mean', 'tldr this',
    'is there a refund policy on this page', 'what are the opening hours listed here',
    'make flashcards from this page', 'what does the author recommend', 'explain the chart on this page',
    'find the phone number on this page', 'summarize the comments under this post',
    'what are the requirements in this listing', 'turn this page into a checklist',
    'how much does it cost according to this page', 'what are the side effects mentioned here',
    'give me three questions about this article', 'rewrite this page for a child',
    'what changed in this release note', 'extract the table on this page as csv',
    'what is this page about', 'quiz me on this page', 'what are the pros and cons listed here',
    'summarize this video description', 'who wrote this and when', 'explain the steps on this page',
    'what are the warnings on this page', 'is this article biased',
    'what is the deadline mentioned on this page', 'summarize this thread for me', 'explain this diagram',
    'what are the shipping options on this page', 'pull the email addresses from this page',
    'what questions does this faq answer', 'condense this page into one paragraph',
    'what is the return window on this product page', 'list the tools this tutorial needs',
    'what problem does this project solve', 'what does this error page say to do',
    'outline this lecture transcript', 'what are the main characters in this review',
    'how long does this recipe take', 'what does this contract say about cancellation',
    'explain the math on this page', 'which sizes are available here', 'what is the verdict of this review',
    'what time zone is this event in', 'name the sources this article cites',
]
PAGE_MULTI = [
    'compare these two tabs', 'which of these tabs is cheaper', 'summarize both tabs',
    'what do these pages disagree about', 'compare the specs in these tabs',
    'combine the reviews from these tabs', 'which of these apartments is closer to the park',
    'make a table comparing these tabs',
]

COMMANDS = [
    'turn on dark mode', 'open keyboard shortcuts', 'mute this tab', 'clear cookies for this site',
    'reopen the last closed tab', 'open a private window', 'pin this tab', 'show downloads',
    'open settings', 'change the default search engine', 'turn off the ad blocker here',
    'zoom to 125 percent', 'open history', 'take a screenshot of this page', 'split view with the next tab',
    'show bookmarks', 'open extensions', 'reload without cache', 'move this tab to a new window',
    'open appearance settings', 'turn off notifications for this site', 'close all other tabs',
    'enable reader mode', 'open the developer console', 'tidy my tabs', 'change the accent color',
    'open privacy settings', 'turn on auto archive for old tabs', 'switch to the household space',
    'new tab', 'duplicate this tab', 'bookmark this page', 'show the sidebar', 'hide the sidebar',
    'open memory settings', 'change the mini popup shortcut', 'import bookmarks from safari',
    'check for updates', 'open the model settings', 'reset search ranking',
    'set the language to spanish', 'turn on spell check', 'open site permissions',
    'pop out this video', 'find on page', 'print this page', 'copy the page link',
    'close this tab', 'open a new window', 'show recently closed', 'toggle full screen',
    'open agent permissions', 'turn off sound for this tab', 'show password manager',
    'clear browsing history from today', 'open the downloads folder', 'restore my last session',
    'change the theme to aurora', 'turn on frosted glass', 'show tab search',
    'open account settings', 'manage space sign ins', 'disable javascript for this site',
    'enable the experiments page', 'open the task manager', 'zoom out', 'reset zoom',
    'move tab to the studio space', 'open notification settings', 'send feedback',
    'show keyboard shortcut list', 'turn off autoplay', 'open cookie settings',
    'change download location', 'block popups on this site', 'turn on do not track',
    'open the reading list', 'rename this space', 'open search settings', 'archive this tab',
]

RECALL_CMD_T = [
    'that article about tide pools I read last week', 'the recipe I looked at yesterday',
    'the hiking trail I found on sunday', 'the apartment listing I saw this morning',
    'the video about bread scoring from earlier', 'what was that site with the free fonts',
    'the podcast episode about sleep I opened last month', 'the bike shop page from tuesday',
    'that blog post about minimalist packing', 'the flight I was looking at last night',
    'what was the name of that knitting pattern site', 'the news story about the new library',
    'the forum thread about my router problem', 'the paint colors I compared last week',
    'that guide to pruning roses I read', 'the job posting I saved a few days ago',
    'the map of the farmers market from earlier', 'what did I read about solar panels',
    'the tutorial about css animations I watched', 'the concert tickets page from friday',
    'the camping gear review I read recently', 'that page with the kids science experiments',
    'the restaurant menu I opened yesterday', 'what was that chat about the garden plan',
    'the article on composting I read this week', 'the lamp I looked at on the furniture site',
    'the train times page from this morning', 'the essay about attention I read last month',
    'that thread about keyboard switches', 'the tax form page I had open earlier',
]
RECALL_MINI = [
    'the note where I wrote about the beehive inspection', 'my notes from the choir meeting last week',
    'what did I write about the roof leak', 'the note with the garden seed list',
    'my thoughts on the book club pick from last month', 'the journal entry from my birthday',
    'where did I write the wifi password for the cabin', 'the note about the kayak trip plans',
    'my meeting notes from tuesday', 'the list of gift ideas I made in november',
    'what did I note about the dentist appointment', 'the draft of the newsletter I started',
    'my notes on the marathon training plan', 'the note where I tracked the bread starter',
    'what did I decide about the paint colors', 'the reading notes on the history book',
    'the note with the recipe for grandma\'s soup', 'my brainstorm about the shop name',
    'the summary I wrote after the workshop', 'where are my notes on the solar quote',
    'the note about the neighbor\'s fence', 'what did I write after the parent teacher meeting',
    'my packing list from the last trip', 'the note with the volunteer schedule',
    'the ideas I jotted down for the school fair', 'my notes on the pottery glaze tests',
    'what did I write about the car repair', 'the note listing the plant care routine',
    'my notes from the city council meeting', 'the draft speech for the retirement party',
]

QUICK = [
    '17% of 240', '5 miles in km', 'sqrt 2', '3pm pst in cet', '100 f to c', '12 * 37', '2^16',
    '1 cup in ml', '45 usd in eur', '150 lbs in kg', '7 days in hours', '0.375 as a fraction',
    '1024 / 64', '30 cm in inches', '9:30 am tokyo time', '15% tip on 86', '72 f in c',
    '3 tbsp in tsp', '1 gallon in liters', '256 mb in gb', '18 + 27 + 39', '6 ft in cm', 'pi * 4^2',
    '40 mph in kph', '2 liters in cups', '25 c to f', '500 g in oz', '1 mile in feet', '365 * 24',
    '50 eur in gbp', '3 hours in minutes', '12 inches in cm', '8 oz in grams', '99 / 3', '10 km in miles',
    '4 quarts in gallons', 'half of 3/4', '1 acre in sq m', '200 cad in usd', '13 squared', '7 * 8 * 9',
    '20% off 85', '1 kb in bytes', '60 kph in mph', '0.5 kg in lbs', '11 pm london in new york',
    '1.5 hours in minutes', '3 feet in meters', '400 ml in cups', 'cube root of 27',
]

AMBIGUOUS = [
    # (query, intent)
    ('harbor', 'navigate_local'), ('quill', 'navigate_local'), ('orbit', 'navigate_local'),
    ('ledgerly', 'navigate_local'), ('copperleaf pay', 'navigate_local'), ('marlow', 'navigate_local'),
    ('kestrel', 'navigate_local'), ('brightwell', 'navigate_local'), ('fernway', 'navigate_local'),
    ('pinecrest', 'navigate_local'), ('tidew', 'navigate_local'), ('velvet', 'navigate_local'),
    ('saltmarsh', 'navigate_local'), ('juniper', 'navigate_local'), ('wrenfield', 'navigate_local'),
    ('amberline', 'navigate_local'), ('northgate', 'navigate_local'), ('lattice', 'navigate_local'),
    ('riverbend', 'navigate_local'), ('sorrel', 'navigate_local'), ('thistle', 'navigate_local'),
    ('granite', 'navigate_local'), ('mosswood', 'navigate_local'), ('pebble', 'navigate_local'),
    ('tide tables', 'navigate_local'), ('cobalt', 'navigate_local'), ('harvest', 'navigate_local'),
    ('greenhouse', 'navigate_local'), ('choir', 'navigate_local'), ('roofing', 'navigate_local'),
    ('kayak', 'navigate_local'), ('marathon', 'navigate_local'), ('preview app', 'navigate_local'),
    ('jellyfish', 'web_search'), ('volcano', 'web_search'), ('aurora borealis', 'web_search'),
    ('photosynthesis', 'web_search'), ('saturn rings', 'web_search'), ('origami', 'web_search'),
    ('haiku', 'web_search'), ('tsunami', 'web_search'), ('sourdough', 'web_search'), ('tango', 'web_search'),
    ('downloads', 'command_or_setting'), ('history', 'command_or_setting'), ('bookmarks', 'command_or_setting'),
    ('settings', 'command_or_setting'), ('extensions', 'command_or_setting'), ('shortcuts', 'command_or_setting'),
    ('appearance', 'command_or_setting'),
]


def context(surface, page, tabs, app):
    return {'surface': surface, 'pageAvailable': page, 'selectedTabCount': tabs, 'invokingApp': app}


def tab_item(kind, title, url):
    item = {'kind': kind, 'title': title}
    if url:
        item['url'] = url
    return item


def file_item(kind, title, path):
    return {'kind': kind, 'title': title, 'path': path}


def build():
    rng = random.Random(SEED)
    cases = []
    items = {'cmd-t': [], 'mini': []}

    def candidates(rng, surface, target=None):
        pool = TABS if surface == 'cmd-t' else FILES
        make = tab_item if surface == 'cmd-t' else file_item
        picked = [make(*row) for row in rng.sample(pool, 4)]
        if target and target not in picked:
            picked[rng.randrange(len(picked))] = target
        return picked

    def add(slice_name, surface, query, intent, route, ctx, local):
        number = len(cases) + 1
        known = items[surface]
        for item in local:
            if item not in known:
                known.append(item)
        cases.append({'id': f'{slice_name}:{surface}:{number:03d}', 'slice': slice_name, 'surface': surface,
                      'query': query, 'intent': intent, 'expectedRoute': route,
                      'context': ctx, 'candidates': [known.index(item) for item in local]})

    # navigate_local: 50 Cmd-T, 33 Mini over Finder, 17 Mini over Xcode.
    nav = [(q, tab_item(kind, title, url)) for q, title, kind, url in NAV_CMD_T]
    for title, url, kind in NAV_CMD_T_EXTRA:
        words = title.replace('—', ' ').replace('&', ' ').split()
        nav.append((' '.join(words[:2]).lower(), tab_item(kind, title, url)))
        nav.append((words[0].lower()[:5], tab_item(kind, title, url)))
    for query, target in nav[:50]:
        add('navigate_local', 'cmd-t', query, 'navigate_local', 'none', context('cmd-t', True, 0, None),
            candidates(rng, 'cmd-t', target))
    finder = [(q, next(file_item(*row) for row in FILES if row[1] == title)) for q, title, _ in NAV_MINI_FINDER]
    for name in NAV_MINI_FINDER_EXTRA:
        stem = name.rsplit('.', 1)[0].replace('-', ' ').lower()
        finder.append((' '.join(stem.split()[:2]), file_item('file', name, f'~/Documents/{name}')))
    for query, target in finder[:33]:
        add('navigate_local', 'mini', query, 'navigate_local', 'none', context('mini', False, 0, FINDER),
            candidates(rng, 'mini', target))
    xcode = [(q, next(file_item(*row) for row in FILES if row[1] == title)) for q, title, _ in NAV_MINI_XCODE]
    for name in NAV_MINI_XCODE_EXTRA:
        xcode.append((name.rsplit('.', 1)[0].lower(), file_item('file', name, f'~/Developer/Reef/Sources/{name}')))
    for query, target in xcode[:17]:
        add('navigate_local', 'mini', query, 'navigate_local', 'none', context('mini', False, 0, XCODE),
            candidates(rng, 'mini', target))

    web = list(WEB_TOPICS)
    rng.shuffle(web)
    for query in web[:50]:
        add('web_search', 'cmd-t', query, 'web_search', 'none', context('cmd-t', True, 0, None), candidates(rng, 'cmd-t'))
    for query in web[50:100]:
        add('web_search', 'mini', query, 'web_search', 'none', context('mini', False, 0, FINDER), candidates(rng, 'mini'))

    for query in ASK_CMD_T:
        add('ask_aux', 'cmd-t', query, 'ask_aux', 'ask-aux', context('cmd-t', True, 0, None), candidates(rng, 'cmd-t'))
    for query in ASK_MINI_SLACK:
        add('ask_aux', 'mini', query, 'ask_aux', 'ask-aux', context('mini', False, 0, SLACK), candidates(rng, 'mini'))
    for query in ASK_MINI_VSCODE:
        add('ask_aux', 'mini', query, 'ask_aux', 'ask-aux', context('mini', False, 0, VSCODE), candidates(rng, 'mini'))

    single = list(PAGE_SINGLE)
    rng.shuffle(single)
    for query in single[:25]:
        add('ask_page_context', 'cmd-t', query, 'ask_page_context', 'ask-page', context('cmd-t', True, 0, None),
            candidates(rng, 'cmd-t'))
    for query in PAGE_MULTI[:5]:
        add('ask_page_context', 'cmd-t', query, 'ask_page_context', 'ask-page', context('cmd-t', True, 2, None),
            candidates(rng, 'cmd-t'))
    for query in single[25:52]:
        add('ask_page_context', 'mini', query, 'ask_page_context', 'ask-aux', context('mini', True, 0, AUX),
            candidates(rng, 'mini'))
    for query in PAGE_MULTI[5:]:
        add('ask_page_context', 'mini', query, 'ask_page_context', 'ask-aux', context('mini', True, 2, AUX),
            candidates(rng, 'mini'))

    commands = list(COMMANDS)
    rng.shuffle(commands)
    for query in commands[:40]:
        add('command_or_setting', 'cmd-t', query, 'command_or_setting', 'none', context('cmd-t', True, 0, None),
            candidates(rng, 'cmd-t'))
    for query in commands[40:80]:
        add('command_or_setting', 'mini', query, 'command_or_setting', 'none', context('mini', False, 0, AUX),
            candidates(rng, 'mini'))

    for query in RECALL_CMD_T:
        add('recall', 'cmd-t', query, 'recall', 'none', context('cmd-t', True, 0, None), candidates(rng, 'cmd-t'))
    for query in RECALL_MINI:
        add('recall', 'mini', query, 'recall', 'none', context('mini', False, 0, OBSIDIAN), candidates(rng, 'mini'))

    quick = list(QUICK)
    rng.shuffle(quick)
    for index, query in enumerate(quick):
        surface = 'cmd-t' if index < 25 else 'mini'
        add('quick_answer', surface, query, 'navigate_local', 'none',
            context(surface, surface == 'cmd-t', 0, None), candidates(rng, surface))

    ambiguous = list(AMBIGUOUS)
    rng.shuffle(ambiguous)
    known = {'cmd-t': [tab_item(*row) for row in TABS] + [tab_item(kind, title, url) for title, url, kind in NAV_CMD_T_EXTRA],
             'mini': [file_item(*row) for row in FILES] + [file_item('file', name, f'~/Documents/{name}')
                                                          for name in NAV_MINI_FINDER_EXTRA]}
    for index, (query, intent) in enumerate(ambiguous):
        surface = 'cmd-t' if index < 25 else 'mini'
        local = candidates(rng, surface)
        # A bare name is local when something on this surface carries it; otherwise it stays a toss-up.
        word = query.split()[0]
        match = next((item for item in known[surface] if item['title'].lower().startswith(word)), None)
        local.append(match if match and intent == 'navigate_local' else rng.choice(known[surface]))
        add('ambiguous_boundary', surface, query, intent, 'none', context(surface, surface == 'cmd-t', 0, None), local)

    queries = [case['query'] for case in cases]
    assert len(cases) == 600 and len(set(queries)) == len(queries), 'Expected 600 distinct queries'
    return {'version': 3, 'total': len(cases), 'items': items, 'cases': cases}


def render():
    """One case per line keeps the file small and its diffs readable."""
    data = build()
    line = lambda value: json.dumps(value, ensure_ascii=False)
    pools = ',\n'.join(f'{line(surface)}: [\n' + ',\n'.join(map(line, rows)) + '\n]'
                        for surface, rows in data['items'].items())
    cases = ',\n'.join(map(line, data['cases']))
    return (f'{{"version": {data["version"]}, "total": {data["total"]},\n"items": {{\n{pools}\n}},\n'
            f'"cases": [\n{cases}\n]}}\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--check', action='store_true', help='fail if cases.json differs from the generator')
    args = parser.parse_args()
    text = render()
    if args.check:
        if not CASES.is_file() or CASES.read_text(encoding='utf-8') != text:
            sys.exit('cases.json is stale. Run python3 -B scripts/launcher-ml/make_cases.py')
        print('cases.json is current')
        return
    CASES.write_text(text, encoding='utf-8')
    print(f'Wrote {CASES}')


if __name__ == '__main__':
    main()
