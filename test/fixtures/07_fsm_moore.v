module fsm_moore (
  input  clk,
  input  rst,
  input  go,
  output reg done
);
  localparam IDLE = 2'd0;
  localparam RUN  = 2'd1;
  localparam DONE = 2'd2;
  reg [1:0] state;
  reg [1:0] next_state;

  always @(posedge clk or posedge rst) begin
    if (rst)
      state <= IDLE;
    else
      state <= next_state;
  end

  always @(*) begin
    next_state = state;
    done = 1'b0;
    case (state)
      IDLE: if (go) next_state = RUN;
      RUN: next_state = DONE;
      DONE: begin
        done = 1'b1;
        next_state = IDLE;
      end
      default: next_state = IDLE;
    endcase
  end
endmodule
