import { meetingRoom } from "../src/application.js";

export default function MeetingRoomPage() {
  return <main><h1>Meeting rooms</h1><a href={meetingRoom.next.publicMountPaths.administrationPath}>Administration</a></main>;
}
