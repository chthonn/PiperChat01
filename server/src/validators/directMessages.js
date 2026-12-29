import {
  emojiValidator,
  friendIdValidator,
  messageContentValidator,
  messageSenderIdValidator,
  timestampValidator,
} from "./commonValidators.js";

export const getDirectMessagesValidator = [friendIdValidator()];

export const sendDirectMessageValidator = [
  friendIdValidator(),
  messageContentValidator("content"),
];

export const editDirectMessageValidator = [
  friendIdValidator(),
  timestampValidator(),
  messageContentValidator("content"),
];

export const deleteDirectMessageValidator = [
  friendIdValidator(),
  timestampValidator(),
];

export const toggleDirectMessageReactionValidator = [
  friendIdValidator(),
  timestampValidator(),
  messageSenderIdValidator(),
  emojiValidator(),
];
