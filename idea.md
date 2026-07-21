Title 
1. to title bar shows the session path and active git branch.
   and design a drop down menu for the file path in the title
   bar as replacing the folder selector and folder add treatment
   in the sidebar top.
2. research and design a branch selector for the title bar branch indicator
3. add a bell icon to the right. use the bell svg below with
   muted/subtle color when their is no notification from claude code
   use the bell-ring with app text color when there is a notifiction.
   clicking on the bell button show a menu of notification from claude
   and clicking on a notification updates the app to show the active
   chat session.
   bell = <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon icon-tabler icons-tabler-outline icon-tabler-bell">
	<path stroke="none" d="M0 0h24v24H0z" fill="none" />
	<path d="M10 5a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3h-16a4 4 0 0 0 2 -3v-3a7 7 0 0 1 4 -6" />
	<path d="M9 17v1a3 3 0 0 0 6 0v-1" />
   </svg>
   bell-right = <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon icon-tabler icons-tabler-outline icon-tabler-bell-ringing">
	<path stroke="none" d="M0 0h24v24H0z" fill="none" />
	<path d="M10 5a2 2 0 0 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3h-16a4 4 0 0 0 2 -3v-3a7 7 0 0 1 4 -6" />
	<path d="M9 17v1a3 3 0 0 0 6 0v-1" />
	<path d="M21 6.727a11.05 11.05 0 0 0 -2.794 -3.727" />
	<path d="M3 6.727a11.05 11.05 0 0 1 2.792 -3.727" />
    </svg>

Sidebar:
1. research and design adding a git tree toggle in the sidebar. it should swap with the
   file tree view instead of stack
2. show basic diff indicators in the file tree


In the chat
1. Move the information in the header to the composer.
   It can be place above or below as long as a single row
   is maintaine for each. Continue to allow multi line compose
   text area.

